import { locateFrameOwner, type OwnerPath } from './frame-owner';
type Point = { x: number; y: number };
type Frame = { frameId: number; parentFrameId: number; documentId: string };

async function inDocument<T>(
  tabId: number,
  documentId: string,
  func: (...args: any[]) => T,
  args: any[] = [],
): Promise<T> {
  const results = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'ISOLATED',
    func,
    args,
  });
  if (results.length !== 1 || results[0].result == null)
    throw new Error('FRAME_CHANGED: frame returned no geometry; scan again');
  const result = results[0].result as any;
  if (result.error) throw new Error(result.error);
  return result;
}

// Runs in the parent document. WindowProxy identity works across origins and duplicate URLs.
function ownerStep(path: OwnerPath, point?: Point, viewport?: { width: number; height: number }) {
  const dom = (window as any).__aebDom;
  let node: any = document;
  for (const step of path)
    node = node && (step === 'shadow' ? dom.shadow(node) : node.children[step]);
  const owner = node as HTMLElement | undefined;
  if (!owner?.isConnected || (window as any).__aebFrameOwner?.deref() !== owner)
    return { error: 'FRAME_CHANGED: iframe owner moved or was replaced' };
  if (!point) {
    owner.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    return { ok: true };
  }
  if (dom.blocked(owner)) return { error: 'NOT_INTERACTABLE: iframe owner is hidden or inert' };
  let matrix = new DOMMatrix();
  for (let el: Element | undefined = owner; el; el = dom.parent(el)) {
    const style = getComputedStyle(el);
    if (style.perspective !== 'none')
      return { error: 'FRAME_TRANSFORM_UNSUPPORTED: perspective iframe transform' };
    const transform = new DOMMatrix(style.transform === 'none' ? undefined : style.transform);
    if (!transform.is2D) return { error: 'FRAME_TRANSFORM_UNSUPPORTED: 3D iframe transform' };
    // Individual rotate/scale properties need their own matrix, separate from transform.
    if (style.rotate !== 'none' || style.scale !== 'none')
      return { error: 'FRAME_TRANSFORM_UNSUPPORTED: individual rotate/scale; use CSS transform' };
    matrix = transform.multiply(matrix);
  }
  const rect = owner.getBoundingClientRect();
  const w = owner.offsetWidth,
    h = owner.offsetHeight;
  const xs = [0, matrix.a * w, matrix.c * h, matrix.a * w + matrix.c * h];
  const ys = [0, matrix.b * w, matrix.d * h, matrix.b * w + matrix.d * h];
  const spanX = Math.max(...xs) - Math.min(...xs),
    spanY = Math.max(...ys) - Math.min(...ys);
  if (!spanX || !spanY || !viewport?.width || !viewport.height)
    return { error: 'NOT_INTERACTABLE: iframe has no usable viewport' };
  const style = getComputedStyle(owner);
  const paddingX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const paddingY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const x =
    owner.clientLeft +
    parseFloat(style.paddingLeft) +
    (point.x * (owner.clientWidth - paddingX)) / viewport.width;
  const y =
    owner.clientTop +
    parseFloat(style.paddingTop) +
    (point.y * (owner.clientHeight - paddingY)) / viewport.height;
  const mapped = {
    x: rect.left + ((matrix.a * x + matrix.c * y - Math.min(...xs)) * rect.width) / spanX,
    y: rect.top + ((matrix.b * x + matrix.d * y - Math.min(...ys)) * rect.height) / spanY,
  };
  if (
    !Number.isFinite(mapped.x) ||
    !Number.isFinite(mapped.y) ||
    mapped.x < 0 ||
    mapped.y < 0 ||
    mapped.x >= innerWidth ||
    mapped.y >= innerHeight ||
    dom.hit(mapped.x, mapped.y) !== owner
  )
    return {
      error: 'NOT_INTERACTABLE: iframe target is clipped or covered in an ancestor document',
    };
  return { point: mapped, viewport: { width: innerWidth, height: innerHeight } };
}

export async function prepareFrameInput(tabId: number, frameId: number, documentId?: string) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const byId = new Map((frames || []).map((frame) => [frame.frameId, frame]));
  const chain: Frame[] = [];
  for (let id = frameId; ;) {
    const frame = byId.get(id);
    if (!frame?.documentId || chain.some((item) => item.frameId === id))
      throw new Error('FRAME_CHANGED: incomplete frame ancestry; scan again');
    chain.unshift(frame);
    if (id === 0) break;
    id = frame.parentFrameId;
  }
  if (documentId && chain.at(-1)!.documentId !== documentId)
    throw new Error('STALE_DOCUMENT: the target frame navigated; scan again');
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: chain.map((frame) => frame.documentId) },
    world: 'ISOLATED',
    files: ['inject-scripts/dom-access.js'],
  });
  const paths: OwnerPath[] = [];
  for (let i = 1; i < chain.length; i++) {
    const path = await locateFrameOwner(tabId, chain[i].documentId, chain[i - 1].documentId);
    paths.push(path);
    await inDocument(tabId, chain[i - 1].documentId, ownerStep, [path]);
  }
  return async (point: Point) => {
    // Scrolling updates DOM geometry before Chrome updates OOPIF compositor hit regions.
    // Let a paint complete before mapping and dispatching into the moved frame surfaces.
    await inDocument(
      tabId,
      chain[0].documentId,
      () =>
        new Promise((resolve) => {
          let frame = 0;
          const timer = setTimeout(() => {
            cancelAnimationFrame(frame);
            resolve({ error: 'NOT_INTERACTABLE: iframe layout did not reach a rendered frame' });
          }, 2000);
          frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => {
              clearTimeout(timer);
              resolve({ ok: true });
            });
          });
        }),
    );
    let viewport = await inDocument(tabId, chain.at(-1)!.documentId, () => ({
      width: innerWidth,
      height: innerHeight,
    }));
    for (let i = chain.length - 1; i > 0; i--) {
      const result = await inDocument(tabId, chain[i - 1].documentId, ownerStep, [
        paths[i - 1],
        point,
        viewport,
      ]);
      point = result.point!;
      viewport = result.viewport!;
    }
    for (const frame of chain) {
      const current = await chrome.webNavigation.getFrame({ tabId, frameId: frame.frameId });
      if (current?.documentId !== frame.documentId)
        throw new Error('STALE_DOCUMENT: frame ancestry changed before input; scan again');
    }
    return point;
  };
}

export async function verifyFrameFocus(tabId: number, frameId: number, documentId?: string) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
  if (!frame?.documentId || (documentId && frame.documentId !== documentId))
    throw new Error('STALE_DOCUMENT: focused frame changed; scan again');
  const focused = await inDocument(tabId, frame.documentId, () => {
    let el = document.activeElement;
    while (el instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(el)?.activeElement)
      el = chrome.dom.openOrClosedShadowRoot(el)!.activeElement;
    return {
      ok: document.hasFocus() && !!el && !['IFRAME', 'FRAME', 'OBJECT'].includes(el.tagName),
    };
  });
  if (!focused.ok)
    throw new Error(
      'NOT_INTERACTABLE: requested frame does not own keyboard focus; trusted-click its control first',
    );
}
