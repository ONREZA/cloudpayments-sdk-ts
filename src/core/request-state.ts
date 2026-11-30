const IDEMPOTENCY_WINDOW_MS = 3_600_000;

export interface ReplayDeadline {
	monotonic: number;
	wall: number;
}

export interface RequestState {
	replayDeadline?: ReplayDeadline;
}

// Carry the dispatch deadline without adding metadata to public options or JSON responses.
const states = new WeakMap<object, RequestState>();

export function trackRequestState(options: object): RequestState {
	const state: RequestState = {};
	states.set(options, state);
	return state;
}

export function getRequestState(options: object): RequestState | undefined {
	return states.get(options);
}

export function createReplayDeadline(): ReplayDeadline {
	return {
		monotonic: performance.now() + IDEMPOTENCY_WINDOW_MS,
		wall: Date.now() + IDEMPOTENCY_WINDOW_MS,
	};
}

export function isReplayDeadlineReached(
	deadline: ReplayDeadline | undefined,
	delayMs = 0,
): boolean {
	if (deadline === undefined) return false;
	// The wall clock includes system suspend, while the monotonic clock tolerates wall clock rollback.
	return performance.now() + delayMs >= deadline.monotonic || Date.now() + delayMs >= deadline.wall;
}

export function moduleReplayDeadline(deadline: ReplayDeadline | undefined): number | undefined {
	if (deadline === undefined) return undefined;
	// Module subclasses receive the deadline on the same time axis as performance.now().
	const wallTimeRemainingMs = deadline.wall - Date.now();
	return Math.min(deadline.monotonic, performance.now() + wallTimeRemainingMs);
}
