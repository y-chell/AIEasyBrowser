export type OwnerPath = Array<number | 'shadow'>;

/** Shadow-tree browsing contexts are absent from window.frames in Chrome. Identify the owner
 * by the replying WindowProxy, not URL, name, index, or a page-visible DOM marker. */
export async function locateFrameOwner(
  tabId: number,
  childDocument: string,
  parentDocument: string,
): Promise<OwnerPath> {
  const token = crypto.randomUUID();
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: [childDocument] },
    world: 'ISOLATED',
    args: [token],
    func: (token: string) => {
      const listener = (event: MessageEvent) => {
        if (event.isTrusted && event.source === parent && event.data?.aebFrameProbe === token) {
          parent.postMessage({ aebFrameReply: token }, '*');
          clearTimeout(timer);
          removeEventListener('message', listener);
        }
      };
      const timer = setTimeout(() => removeEventListener('message', listener), 2000);
      addEventListener('message', listener);
    },
  });
  const results = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [parentDocument] },
    world: 'ISOLATED',
    args: [token],
    func: (token: string) =>
      new Promise<OwnerPath>((resolve) => {
        const owners: Element[] = [];
        const roots: Array<Document | ShadowRoot> = [document];
        while (roots.length) {
          const root = roots.pop()!;
          owners.push(...root.querySelectorAll('iframe,frame,object'));
          for (const el of root.querySelectorAll('*')) {
            const shadow = el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null;
            if (shadow) roots.push(shadow);
          }
        }
        const listener = (event: MessageEvent) => {
          if (!event.isTrusted || event.data?.aebFrameReply !== token) return;
          const owner = owners.find(
            (el) => (el as HTMLIFrameElement).contentWindow === event.source,
          );
          if (!owner) return;
          const path: OwnerPath = [];
          for (let el: Element | null = owner; el;) {
            const parentNode = el.parentNode as Document | ShadowRoot | Element;
            path.unshift(Array.from(parentNode.children).indexOf(el));
            if (parentNode instanceof ShadowRoot) {
              path.unshift('shadow');
              el = parentNode.host;
            } else el = parentNode instanceof Element ? parentNode : null;
          }
          clearTimeout(timer);
          removeEventListener('message', listener);
          (window as any).__aebFrameOwner = new WeakRef(owner);
          resolve(path);
        };
        const timer = setTimeout(() => {
          removeEventListener('message', listener);
          resolve([]);
        }, 1500);
        addEventListener('message', listener);
        for (const owner of owners)
          (owner as HTMLIFrameElement).contentWindow?.postMessage({ aebFrameProbe: token }, '*');
      }),
  });
  const path = results[0]?.result;
  if (!Array.isArray(path) || !path.length)
    throw new Error(
      'FRAME_MAPPING_FAILED: child did not identify its owner in the expected parent document',
    );
  return path;
}

export async function verifyFrameOwner(
  tabId: number,
  documentId: string,
  path: OwnerPath,
): Promise<void> {
  const results = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'ISOLATED',
    args: [path],
    func: (path: OwnerPath) => {
      let node: any = document;
      for (const step of path)
        node =
          node &&
          (step === 'shadow' ? chrome.dom.openOrClosedShadowRoot(node) : node.children[step]);
      return !!node?.isConnected && (window as any).__aebFrameOwner?.deref() === node;
    },
  });
  if (results[0]?.result !== true)
    throw new Error('FRAME_CHANGED: iframe owner moved or was replaced during lookup');
}
