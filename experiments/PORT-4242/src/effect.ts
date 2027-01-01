/** Effect v4 surface: a scoped log and a `Stream` with a typed error channel. */

import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import {
  PaneLog,
  PaneLogError,
  type Connector,
  type FollowOptions,
  type LogRecord,
  type PaneLogOptions
} from "./log.ts"

export const make = (
  connector: Connector,
  options?: PaneLogOptions
): Effect.Effect<PaneLog, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => new PaneLog(connector, options)),
    (log) => Effect.sync(() => log.close())
  )

export const follow = (
  log: PaneLog,
  pane: string,
  options?: FollowOptions
): Stream.Stream<LogRecord, PaneLogError> =>
  Stream.suspend(() =>
    Stream.fromAsyncIterable(log.follow(pane, options), (error) =>
      error instanceof PaneLogError ? error : new PaneLogError("protocol", String(error))
    )
  )
