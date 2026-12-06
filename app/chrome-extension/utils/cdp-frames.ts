import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { getOwnedSession, waitForChildTargets } from '@/utils/cdp-event-hub';
import { locateFrameOwner, verifyFrameOwner, type OwnerPath } from './frame-owner';

/**
 * Maps an extension frame ID (webNavigation / scripting, a number) to its CDP frame and session.
 *
 * Chrome exposes no shared key: chrome.runtime.getFrameId is absent in content scripts (Chrome 156),
 * webNavigation documentId and CDP loaderId differ, CDP frame names come from the owner element
 * id, and two iframes may load the same URL. The mapping therefore goes through the owner element:
 * each frame identifies its owner through WindowProxy identity, and in
 * the parent's CDP session its DOM path selects the owner whose DOM.describeNode frameId
 * is the CDP frame. An OOPIF's CDP frame ID equals its target ID, which selects the held child
 * session. Owner paths are checked against the node retained in the extension isolated world.
 */

const MAP_WORLD = 'aeb-frame-map';
const MAP_GROUP = 'aeb-frame-map';

export interface ResolvedFrame {
  frameId: number;
  cdpFrameId: string;
  /** Child CDP session for frames inside an OOPIF; absent in the tab's root session. */
  sessionId?: string;
  /** The frame is the main frame of its CDP session (tab top frame or OOPIF root). */
  sessionRoot: boolean;
}

function fail(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

function send<T = any>(tabId: number, method: string, params: object, sessionId?: string) {
  return cdpSessionManager.sendCommand<T>(tabId, method, params, sessionId);
}

interface FrameTreeNode {
  frame: { id: string };
  childFrames?: FrameTreeNode[];
}

function collectIds(node: FrameTreeNode, ids: Set<string>) {
  ids.add(node.frame.id);
  for (const child of node.childFrames || []) collectIds(child, ids);
}

/** Frames rendered by one CDP session; OOPIFs are absent and belong to their own child session. */
async function sessionFrames(tabId: number, sessionId: string | undefined) {
  const { frameTree } = await send<{ frameTree: FrameTreeNode }>(
    tabId,
    'Page.getFrameTree',
    {},
    sessionId,
  );
  const ids = new Set<string>();
  collectIds(frameTree, ids);
  return { rootId: frameTree.frame.id, ids };
}

/** Resolve an owner path including closed shadow roots in the parent's CDP session. */
async function ownerFrameId(
  tabId: number,
  sessionId: string | undefined,
  parentCdpFrameId: string,
  path: OwnerPath,
): Promise<string | undefined> {
  const { executionContextId } = await send<{ executionContextId: number }>(
    tabId,
    'Page.createIsolatedWorld',
    { frameId: parentCdpFrameId, worldName: MAP_WORLD },
    sessionId,
  );
  try {
    const found = await send<{ result?: { objectId?: string } }>(
      tabId,
      'Runtime.evaluate',
      {
        contextId: executionContextId,
        expression: 'document',
        objectGroup: MAP_GROUP,
      },
      sessionId,
    );
    let objectId: string | undefined = found.result?.objectId;
    if (!objectId) return undefined;
    // Walk only the owner path, never serialize all descendants/child frame documents.
    for (let offset = 0; offset < path.length;) {
      if (path[offset] === 'shadow') {
        const {
          node,
        }: { node?: { shadowRoots?: Array<{ shadowRootType?: string; backendNodeId: number }> } } =
          await send(tabId, 'DOM.describeNode', { objectId, depth: 1, pierce: true }, sessionId);
        const root = node?.shadowRoots?.find((item) => item.shadowRootType !== 'user-agent');
        if (!root) return undefined;
        const resolved: { object?: { objectId?: string } } = await send(
          tabId,
          'DOM.resolveNode',
          {
            backendNodeId: root.backendNodeId,
            executionContextId,
            objectGroup: MAP_GROUP,
          },
          sessionId,
        );
        objectId = resolved.object?.objectId;
        offset++;
      } else {
        const indexes: number[] = [];
        while (offset < path.length && typeof path[offset] === 'number')
          indexes.push(path[offset++] as number);
        const next = await send<{ result?: { objectId?: string } }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration:
              'function (indexes) { let node = this; for (const index of indexes) node = node?.children[index]; return node || null; }',
            arguments: [{ value: indexes }],
            objectGroup: MAP_GROUP,
          },
          sessionId,
        );
        objectId = next.result?.objectId;
      }
      if (!objectId) return undefined;
    }
    const { node } = await send<{ node?: { frameId?: string } }>(
      tabId,
      'DOM.describeNode',
      { objectId, depth: 1 },
      sessionId,
    );
    return node?.frameId;
  } finally {
    await send(tabId, 'Runtime.releaseObjectGroup', { objectGroup: MAP_GROUP }, sessionId).catch(
      () => undefined,
    );
  }
}

/** Held child session of this task for an OOPIF target; never attaches on its own. */
async function oopifSession(
  tabId: number,
  owner: string | undefined,
  frameId: number,
  targetId: string,
) {
  const hint = `frame ${frameId} is in a cross-process iframe; start chrome_cdp_session on tab ${tabId} in this task first`;
  if (!owner) fail('CDP_SESSION_NOT_STARTED', `${hint} (requires a named task session)`);
  let session;
  try {
    session = getOwnedSession(tabId, owner);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('CDP_SESSION_NOT_STARTED')) fail('CDP_SESSION_NOT_STARTED', hint);
    throw error;
  }
  if (session.ended) {
    fail('CDP_SESSION_ENDED', `tab ${tabId} debugger session ended (${session.ended.reason})`);
  }
  await waitForChildTargets(session);
  const target = [...session.targets.values()].find((item) => item.targetId === targetId);
  if (!target) {
    fail(
      'FRAME_TARGET_NOT_ATTACHED',
      `cross-process frame ${frameId} (target ${targetId}) is not an attached child session of tab ${tabId}`,
    );
  }
  return target.sessionId;
}

/**
 * Resolves an extension frame ID to its CDP frame and session. Must run inside an attach of the
 * tab (cdpSessionManager.withSession or a held session).
 */
export async function resolveFrame(
  tabId: number,
  frameId: number,
  owner: string | undefined,
): Promise<ResolvedFrame> {
  const all = await chrome.webNavigation.getAllFrames({ tabId });
  const byId = new Map((all || []).map((frame) => [frame.frameId, frame]));
  const target = byId.get(frameId);
  if (!target) fail('FRAME_NOT_FOUND', `frame ${frameId} does not exist in tab ${tabId}`);

  const chain: number[] = [];
  for (let id = frameId; id !== 0;) {
    chain.unshift(id);
    const parent = byId.get(id)?.parentFrameId;
    if (parent === undefined || parent < 0) {
      fail('FRAME_NOT_FOUND', `frame ${id} has no parent frame in tab ${tabId}`);
    }
    id = parent;
  }

  const root = await sessionFrames(tabId, undefined);
  if (chain.length === 0) {
    return { frameId: 0, cdpFrameId: root.rootId, sessionRoot: true };
  }

  const trees = new Map<string | undefined, Awaited<ReturnType<typeof sessionFrames>>>([
    [undefined, root],
  ]);
  let sessionId: string | undefined;
  let current = root.rootId;
  let sessionRoot = true;
  for (const id of chain) {
    const child = byId.get(id)!;
    const parent = byId.get(child.parentFrameId)!;
    if (!child.documentId || !parent.documentId)
      fail('FRAME_MAPPING_FAILED', 'frame document identity unavailable');
    const path = await locateFrameOwner(tabId, child.documentId, parent.documentId);
    const next = await ownerFrameId(tabId, sessionId, current, path);
    await verifyFrameOwner(tabId, parent.documentId, path);
    if (!next) {
      fail('FRAME_MAPPING_FAILED', `owner element of frame ${id} changed in its parent document`);
    }
    if (trees.get(sessionId)!.ids.has(next)) {
      sessionRoot = false;
    } else {
      sessionId = await oopifSession(tabId, owner, id, next);
      const child = await sessionFrames(tabId, sessionId);
      if (child.rootId !== next) {
        fail('FRAME_MAPPING_FAILED', `child session of frame ${id} renders another frame`);
      }
      trees.set(sessionId, child);
      sessionRoot = true;
    }
    current = next;
  }

  // The positions were read before the CDP walk; a navigation in between invalidates them.
  for (const id of [0, ...chain]) {
    const after = await chrome.webNavigation.getFrame({ tabId, frameId: id });
    if (!after || after.documentId !== byId.get(id)?.documentId) {
      fail('FRAME_CHANGED', `frame ${id} navigated while it was being resolved; retry`);
    }
  }
  return { frameId, cdpFrameId: current, ...(sessionId ? { sessionId } : {}), sessionRoot };
}

function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** http(s) origins of the documents currently in the tab. */
export async function tabFrameOrigins(tabId: number): Promise<Set<string>> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const origins = new Set<string>();
  for (const frame of frames || []) {
    const origin = originOf(frame.url);
    if (origin) origins.add(origin);
  }
  return origins;
}

/** Browser-level worker targets (shared workers, out-of-scope service workers) of the tab's origins. */
export async function browserWorkerTargets(tabId: number): Promise<chrome.debugger.TargetInfo[]> {
  const origins = await tabFrameOrigins(tabId);
  const targets = await chrome.debugger.getTargets();
  return targets.filter((target) => {
    const origin = originOf(target.url);
    return target.type === 'worker' && origin !== undefined && origins.has(origin);
  });
}
