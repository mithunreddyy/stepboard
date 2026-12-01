/**
 * Puts an AI provider behind the model lane: each chat waits for a slot, then runs, then frees it.
 */
import type { LaneGrant, LaneRequest, ModelLane } from "../engine/lane.ts";
import type { AiProvider } from "./provider.ts";

/** `request` is read at the moment of each call, so it can carry the caller's current priority. */
export function lanedProvider(ai: AiProvider, lane: ModelLane, request: () => LaneRequest, onGrant?: (g: LaneGrant) => void, onWait?: () => void): AiProvider {
  return {
    get name() {
      return ai.name;
    },
    get defaultModel() {
      return ai.defaultModel;
    },
    listModels: () => ai.listModels(),
    async chat(req) {
      onWait?.();
      const grant = await lane.acquire({ ...request(), ...(req.signal ? { signal: req.signal } : {}) });
      try {
        onGrant?.(grant);
        const answer = await ai.chat(req);
        lane.succeeded();
        return answer;
      } catch (err) {
        if ((err as { status?: number }).status === 429) lane.throttled();
        throw err;
      } finally {
        grant.release();
      }
    },
  };
}
