import { jest } from '@jest/globals'
import { AbstractSocketClient } from '../../Socket/Client/types'
import type { MessageUpsertType, WAMessage } from '../../Types'
import type { BinaryNode } from '../../WABinary'

/** In-memory socket client: never connects, records every frame the socket sends */
class FakeSocketClient extends AbstractSocketClient {
	sent: Uint8Array[] = []
	get isOpen() {
		return true
	}
	get isClosed() {
		return false
	}
	get isClosing() {
		return false
	}
	get isConnecting() {
		return false
	}
	connect() {}
	close() {}
	send(data: Uint8Array | string, cb?: (err?: Error) => void) {
		this.sent.push(typeof data === 'string' ? Buffer.from(data) : data)
		cb?.()
		return true
	}
}

jest.unstable_mockModule('../../Socket/Client/index', () => ({
	AbstractSocketClient,
	WebSocketClient: FakeSocketClient
}))

const { proto } = await import('../../../WAProto/index.js')
const { DEFAULT_CONNECTION_CONFIG } = await import('../../Defaults')
const { default: makeWASocket } = await import('../../Socket')
const { decodeBinaryNode } = await import('../../WABinary')
const { makeSession } = await import('../TestUtils/session')

const ME_ID = '1234567890:1@s.whatsapp.net'
const STATUS_AUTHOR = '100000000000000@lid'

const statusStanza = (attrs: Record<string, string>, content: BinaryNode[]): BinaryNode => ({
	tag: 'status',
	attrs: {
		from: 'status@broadcast',
		participant: STATUS_AUTHOR,
		type: 'text',
		t: Math.floor(Date.now() / 1000).toString(),
		...attrs
	},
	content
})

const plaintext = (text: string): BinaryNode => ({
	tag: 'plaintext',
	attrs: {},
	content: proto.Message.encode({ extendedTextMessage: { text } }).finish()
})

/** The Noise handshake never runs, so outgoing frames are unencrypted: [intro][3-byte length][node] */
const decodeSentFrame = async (frame: Uint8Array) => {
	for (const introSize of [0, 4]) {
		const length = (frame[introSize]! << 16) | (frame[introSize + 1]! << 8) | frame[introSize + 2]!
		if (length === frame.length - introSize - 3) {
			return decodeBinaryNode(Buffer.from(frame.subarray(introSize + 3)))
		}
	}

	throw new Error('unrecognised frame')
}

const setup = async () => {
	const { state, clear } = await makeSession()
	state.creds.me = { id: ME_ID, name: 'Test User' }

	const sock = makeWASocket({ ...DEFAULT_CONNECTION_CONFIG, auth: state, markOnlineOnConnect: false })
	const ws = sock.ws as unknown as FakeSocketClient

	const upserts: { type: MessageUpsertType; message: WAMessage }[] = []
	sock.ev.on('messages.upsert', ({ messages, type }) => {
		upserts.push(...messages.map(message => ({ type, message })))
	})

	return {
		ws,
		sent: () => Promise.all(ws.sent.map(decodeSentFrame)),
		/** the socket buffers events until offline delivery completes; release them */
		upserts: () => {
			sock.ev.flush()
			return upserts
		},
		teardown: async () => {
			await sock.end(undefined)
			await clear()
		}
	}
}

/** handlers run asynchronously off the emitted event; offline nodes also wait for the queue */
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

// The fork acks <status> itself and never decodes it: the bridge does not use statuses.
// Upstream routes it through handleMessage instead; with both listeners every status is answered twice.
describe('<status> stanza', () => {
	it.each([
		['live', { id: 'STATUS_LIVE' }, [plaintext('live status')]],
		['offline', { id: 'STATUS_OFFLINE', offline: '1' }, [plaintext('offline status')]],
		['empty', { id: 'STATUS_EMPTY', t: '1700000000' }, []]
	] as [string, Record<string, string>, BinaryNode[]][])(
		'answers a %s status with exactly one clean ack and emits nothing',
		async (_name, attrs, content) => {
			const { ws, sent, upserts, teardown } = await setup()

			ws.emit('CB:status', statusStanza(attrs, content))
			await settle()

			expect((await sent()).filter(node => node.attrs.id === attrs.id)).toEqual([
				expect.objectContaining({
					tag: 'ack',
					attrs: {
						id: attrs.id,
						class: 'status',
						to: 'status@broadcast',
						participant: STATUS_AUTHOR,
						type: 'text'
					}
				})
			])
			expect(upserts()).toEqual([])
			await teardown()
		}
	)
})
