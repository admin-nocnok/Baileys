import type { BinaryNode } from '../WABinary'

export type MessageType = 'message' | 'status' | 'call' | 'receipt' | 'notification'

type OfflineNode = {
	type: MessageType
	node: BinaryNode
}

export type OfflineNodeProcessorDeps = {
	isWsOpen: () => boolean
	onUnexpectedError: (error: Error, msg: string) => void
	yieldToEventLoop: () => Promise<void>
	/** called with however many nodes were still queued when the socket closed */
	onNodesPending?: (count: number) => void
	/** Used when a batch ran entirely in the microtasks of the previous check phase */
	yieldAgain?: () => Promise<void>
	/** Called when no node waits any more */
	onEmpty?: () => void
}

/** The first nodes after a connect take much longer than later ones, so a turn of the event loop has a time limit too */
const MAX_TURN_MS = 10

/**
 * Creates a processor for offline stanza nodes that:
 * - Queues nodes for sequential processing
 * - Yields to the event loop periodically to avoid blocking
 * - Catches handler errors to prevent the processing loop from crashing
 */
export function makeOfflineNodeProcessor(
	nodeProcessorMap: Map<MessageType, (node: BinaryNode) => Promise<void>>,
	deps: OfflineNodeProcessorDeps,
	batchSize = 10
) {
	let nodes: OfflineNode[] = []
	let isProcessing = false

	const enqueue = (type: MessageType, node: BinaryNode) => {
		nodes.push({ type, node })
		start()
	}

	/** Handles the nodes that wait. Does nothing if that is going on already. */
	const start = () => {
		if (isProcessing || !nodes.length) {
			return
		}

		isProcessing = true

		const promise = async () => {
			let processedInBatch = 0
			let inCheck = false
			let turnStartedAt = performance.now()

			try {
				while (nodes.length && deps.isWsOpen()) {
					const { type, node } = nodes.shift()!

					const nodeProcessor = nodeProcessorMap.get(type)

					if (!nodeProcessor) {
						deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
						continue
					}

					try {
						await nodeProcessor(node)
					} catch (err) {
						deps.onUnexpectedError(err as Error, `processing offline ${type}`)
					}

					processedInBatch++

					// Yield to event loop after processing a batch
					// This prevents blocking the event loop for too long when there are many offline nodes
					if (processedInBatch >= batchSize || performance.now() - turnStartedAt >= MAX_TURN_MS) {
						processedInBatch = 0
						await (inCheck && deps.yieldAgain ? deps.yieldAgain() : deps.yieldToEventLoop())
						// A store read can resume in poll. A nextTick scheduled from this promise
						// runs when its microtasks drain, before any later I/O callback.
						if (deps.yieldAgain) {
							inCheck = true
							process.nextTick(() => {
								inCheck = false
							})
						}

						turnStartedAt = performance.now()
					}
				}
			} finally {
				isProcessing = false
			}

			// The loop exits on a closed socket with whatever is still queued left in place, to be
			// picked up when the next enqueue restarts it. Nothing is lost, but until then those
			// nodes are unhandled and therefore unacked, so the server keeps offering them. Report
			// the depth: a queue that is deep here is the drain outrunning the handler.
			if (nodes.length) {
				deps.onNodesPending?.(nodes.length)
			} else {
				deps.onEmpty?.()
			}
		}

		promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
	}

	/** Forgets the nodes of a connection that ended, except those to keep. The server sends them again, as nothing answered them */
	const clear = (isKept: (node: BinaryNode) => boolean) => {
		nodes = nodes.filter(({ node }) => isKept(node))
	}

	return {
		enqueue,
		/** how many nodes are waiting to be handled -- drives the drain's backpressure */
		pending: () => nodes.length,
		start,
		clear,
		get isProcessing() {
			return isProcessing
		}
	}
}
