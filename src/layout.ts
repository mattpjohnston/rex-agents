import {
  closeBlock,
  DRAWER_BOUNDS,
  floatBlock,
  focusBlock,
  isBlockFocused,
  locateBlock,
  moveBlock,
  openAdjacentTab,
  openFloatingDrawer,
  openSplitPane,
  sessionView,
  setBlockLabel,
  setLayerState,
  setWindowLabel,
  swapBlocks,
  terminalSize,
  type SessionView,
  type SessionViewWindow,
} from "./rex.ts";
import { isTakenOver } from "./store.ts";
import type { AgentKind, LayoutMode, RexLocation, WorkerRecord } from "./types.ts";

const MIN_SPLIT_COLS = 120;

export function workerPaneLabel(
  name: string,
  agent: AgentKind,
  status: "working" | "done" | "taken_over" = "working",
): string {
  if (status === "done") return `✓ ${name} [${agent}]`;
  if (status === "taken_over") return `${name} [${agent}]`;
  return `↳ ${name} [${agent}]`;
}

function findWindowById(
  view: SessionView | null,
  windowId: string | null,
): SessionViewWindow | null {
  if (!view || !windowId) return null;
  return view.windows.find((w) => w.windowId === windowId) ?? null;
}

function findWindowByBlock(view: SessionView | null, blockId: string): SessionViewWindow | null {
  if (!view) return null;
  return (
    view.windows.find((w) => w.layers.some((l) => l.blocks.some((b) => b.blockId === blockId))) ??
    null
  );
}

function hasActiveFloatingDrawer(win: SessionViewWindow | null): boolean {
  if (!win) return false;
  return win.layers.some((l) => l.kind === "floating" && l.blocks.length > 0);
}

function tiledBlocksInWindow(win: SessionViewWindow | null): string[] {
  if (!win) return [];
  const ids: string[] = [];
  for (const layer of win.layers) {
    if (layer.kind === "floating") continue;
    for (const block of layer.blocks) ids.push(block.blockId);
  }
  return ids;
}

export async function openWorkerPane(options: {
  sessionId: string;
  parentWindowId: string | null;
  parentBlockId: string | null;
  layout: LayoutMode;
  startMinimized: boolean;
  keepOpen: boolean;
  label: string;
  cwd: string;
  argv: string[];
  host?: string | null;
}): Promise<{ location: RexLocation; actualLayout: LayoutMode }> {
  const host = options.host?.trim() || null;

  const openTab = async (afterWindowId: string | null) => {
    const location = await openAdjacentTab({
      sessionId: options.sessionId,
      afterWindowId,
      label: options.label,
      cwd: options.cwd,
      keepOpen: options.keepOpen,
      argv: options.argv,
      host,
    });
    return { location, actualLayout: "tab" as const };
  };

  if (host) {
    return openTab(null);
  }

  if (options.layout === "tab") {
    return openTab(options.parentWindowId);
  }

  if (options.layout === "drawer") {
    if (!options.parentWindowId) {
      return openTab(null);
    }
    const view = await sessionView(options.sessionId).catch(() => null);
    const parentWin = findWindowById(view, options.parentWindowId);
    if (hasActiveFloatingDrawer(parentWin)) {
      return openTab(options.parentWindowId);
    }
    const location = await openFloatingDrawer({
      sessionId: options.sessionId,
      windowId: options.parentWindowId,
      label: options.label,
      cwd: options.cwd,
      keepOpen: options.keepOpen,
      argv: options.argv,
      minimized: options.startMinimized,
    });
    return { location, actualLayout: "drawer" };
  }

  if (!options.parentBlockId) {
    return openTab(options.parentWindowId);
  }

  const size = await terminalSize({
    sessionId: options.sessionId,
    windowId: options.parentWindowId,
    blockId: options.parentBlockId,
  });
  if (size && size.cols < MIN_SPLIT_COLS) {
    return openTab(options.parentWindowId);
  }

  const view = await sessionView(options.sessionId).catch(() => null);
  const parentWin =
    findWindowByBlock(view, options.parentBlockId) ?? findWindowById(view, options.parentWindowId);
  const tiled = tiledBlocksInWindow(parentWin);

  if (tiled.length >= 3) {
    return openTab(parentWin?.windowId ?? options.parentWindowId);
  }

  if (tiled.length === 2) {
    const otherBlockId = tiled.find((id) => id !== options.parentBlockId);
    if (otherBlockId) {
      const location = await openSplitPane({
        sessionId: options.sessionId,
        anchorBlockId: otherBlockId,
        direction: "vertical",
        side: "after",
        ratio: 0.5,
        label: options.label,
        cwd: options.cwd,
        keepOpen: options.keepOpen,
        argv: options.argv,
      });
      return { location, actualLayout: "split" };
    }
  }

  const location = await openSplitPane({
    sessionId: options.sessionId,
    anchorBlockId: options.parentBlockId,
    direction: "horizontal",
    side: "after",
    ratio: 0.58,
    label: options.label,
    cwd: options.cwd,
    keepOpen: options.keepOpen,
    argv: options.argv,
  });
  return { location, actualLayout: "split" };
}

function findAnchorBlock(
  view: SessionView | null,
  worker: WorkerRecord,
  currentBlockId: string,
  host: string | null,
): { windowId: string | null; anchorBlockId: string | null } {
  const localParentWindowId = host ? null : worker.parentWindowId;
  const localParentBlockId = host ? null : worker.parentBlockId;
  const parentWin =
    findWindowById(view, localParentWindowId) ?? findWindowById(view, view?.activeWindowId ?? null);
  const tiled = tiledBlocksInWindow(parentWin);
  if (localParentBlockId && localParentBlockId !== currentBlockId) {
    if (
      !view ||
      tiled.includes(localParentBlockId) ||
      findWindowByBlock(view, localParentBlockId)
    ) {
      return {
        windowId:
          findWindowByBlock(view, localParentBlockId)?.windowId ?? localParentWindowId ?? null,
        anchorBlockId: localParentBlockId,
      };
    }
  }
  const fallback = tiled.find((id) => id !== currentBlockId) ?? null;
  return {
    windowId: parentWin?.windowId ?? localParentWindowId ?? null,
    anchorBlockId: fallback,
  };
}

export async function switchWorkerLayout(
  worker: WorkerRecord,
  targetLayout: LayoutMode,
  options?: { focus?: boolean },
): Promise<{ location: RexLocation; layout: LayoutMode }> {
  if (!worker.rex) {
    throw new Error(`Worker "${worker.name}" has no active Rex pane`);
  }
  const host = worker.host?.trim() || worker.rex.host?.trim() || null;
  const current = await locateBlock(worker.rex.blockId, worker.rex.sessionId, host);
  if (!current) {
    throw new Error(`Rex pane for worker "${worker.name}" is closed`);
  }

  const focus = options?.focus ?? true;
  const sessionId = current.sessionId;
  const view = await sessionView(sessionId, host).catch(() => null);
  const currentWin = findWindowByBlock(view, current.blockId);
  const currentLayer = currentWin?.layers.find((l) =>
    l.blocks.some((b) => b.blockId === current.blockId),
  );
  const { windowId: parentWindowId, anchorBlockId } = findAnchorBlock(
    view,
    worker,
    current.blockId,
    host,
  );

  if (targetLayout === "drawer") {
    const targetWindowId = parentWindowId ?? current.windowId;
    const targetWin = findWindowById(view, targetWindowId);
    const minimizeOtherDrawers = async (keepLayerId: string | null) => {
      if (!targetWin) return;
      for (const layer of targetWin.layers) {
        if (
          layer.kind === "floating" &&
          layer.state !== "minimized" &&
          layer.layerId !== keepLayerId
        ) {
          await setLayerState(sessionId, layer.layerId, "minimized", false, host).catch(
            () => undefined,
          );
        }
      }
    };

    if (
      currentLayer?.kind === "floating" &&
      (!targetWindowId || current.windowId === targetWindowId)
    ) {
      await minimizeOtherDrawers(currentLayer.layerId);
      await setLayerState(sessionId, currentLayer.layerId, "normal", focus, host);
      return {
        location: { ...current, layerId: currentLayer.layerId },
        layout: "drawer",
      };
    }

    await minimizeOtherDrawers(null);

    if (targetWindowId && current.windowId !== targetWindowId && anchorBlockId) {
      await moveBlock({
        sessionId,
        blockId: current.blockId,
        anchorBlockId,
        direction: "horizontal",
        side: "after",
        ratio: 0.58,
        host,
      });
    }

    const layerId = await floatBlock(sessionId, current.blockId, DRAWER_BOUNDS, host);
    if (layerId) {
      await setLayerState(sessionId, layerId, "normal", focus, host).catch(() => undefined);
    } else if (focus) {
      await focusBlock(current).catch(() => undefined);
    }
    const located = (await locateBlock(current.blockId, sessionId, host).catch(() => null)) ?? {
      sessionId,
      windowId: targetWindowId,
      blockId: current.blockId,
      layerId,
      ...(host ? { host } : {}),
    };
    return { location: located, layout: "drawer" };
  }

  if (targetLayout === "split") {
    if (!anchorBlockId) {
      throw new Error(`Cannot switch "${worker.name}" to split layout: parent pane not found`);
    }
    await moveBlock({
      sessionId,
      blockId: current.blockId,
      anchorBlockId,
      direction: "horizontal",
      side: "after",
      ratio: 0.58,
      host,
    });
    const located = (await locateBlock(current.blockId, sessionId, host).catch(() => null)) ?? {
      sessionId,
      windowId: parentWindowId,
      blockId: current.blockId,
      layerId: null,
      ...(host ? { host } : {}),
    };
    if (focus) {
      await focusBlock(located).catch(() => undefined);
    }
    return { location: located, layout: "split" };
  }

  const totalBlocksInCurrentWin =
    currentWin?.layers.reduce((sum, l) => sum + l.blocks.length, 0) ?? 0;
  if (
    currentLayer?.kind !== "floating" &&
    totalBlocksInCurrentWin === 1 &&
    current.windowId !== (host ? null : worker.parentWindowId)
  ) {
    if (focus) {
      await focusBlock(current).catch(() => undefined);
    }
    return { location: current, layout: "tab" };
  }

  const labelStatus =
    worker.status === "taken_over"
      ? "taken_over"
      : worker.status === "completed"
        ? "done"
        : "working";
  const label = workerPaneLabel(worker.name, worker.agent, labelStatus);

  // Move live PTY into an adjacent tab by swapping with a short-lived placeholder block.
  const temp = await openAdjacentTab({
    sessionId,
    afterWindowId: host ? current.windowId : (worker.parentWindowId ?? current.windowId),
    label,
    cwd: worker.cwd,
    keepOpen: false,
    argv: ["sleep", "5"],
    host,
  });
  try {
    await swapBlocks(sessionId, current.blockId, temp.blockId, host);
  } finally {
    await closeBlock(temp).catch(() => undefined);
  }
  if (temp.windowId) {
    await setWindowLabel(sessionId, temp.windowId, label, host);
  }
  const located = (await locateBlock(current.blockId, sessionId, host).catch(() => null)) ?? {
    sessionId,
    windowId: temp.windowId,
    blockId: current.blockId,
    layerId: null,
    ...(host ? { host } : {}),
  };
  if (focus) {
    await focusBlock(located).catch(() => undefined);
  }
  return { location: located, layout: "tab" };
}

export async function toggleWindowDrawer(
  sessionId: string,
  windowId: string,
  host?: string | null,
): Promise<{ action: "opened" | "minimized" | "none"; layerId?: string }> {
  const view = await sessionView(sessionId, host);
  const win = findWindowById(view, windowId);
  const floating = win?.layers.filter((l) => l.kind === "floating" && l.blocks.length > 0) ?? [];
  if (floating.length === 0) {
    return { action: "none" };
  }

  const openLayer = floating.find((l) => l.state !== "minimized");
  if (openLayer) {
    await setLayerState(sessionId, openLayer.layerId, "minimized", false, host);
    return { action: "minimized", layerId: openLayer.layerId };
  }

  const minimizedLayer = floating[0];
  if (!minimizedLayer) {
    return { action: "none" };
  }
  await setLayerState(sessionId, minimizedLayer.layerId, "normal", true, host);
  return { action: "opened", layerId: minimizedLayer.layerId };
}

export async function closeWorkerPaneIfUnfocused(worker: WorkerRecord): Promise<{
  closed: boolean;
  reason: "closed" | "focused" | "keep_open" | "taken_over" | "no_pane";
}> {
  if (!worker.rex) {
    return { closed: false, reason: "no_pane" };
  }
  if (await isTakenOver(worker.id)) {
    return { closed: false, reason: "taken_over" };
  }
  if (worker.keepOpen) {
    return { closed: false, reason: "keep_open" };
  }
  if (await isBlockFocused(worker.rex)) {
    await setBlockLabel(
      worker.rex.sessionId,
      worker.rex.blockId,
      workerPaneLabel(worker.name, worker.agent, "done"),
      worker.rex.host ?? worker.host,
    );
    return { closed: false, reason: "focused" };
  }
  await closeBlock(worker.rex);
  return { closed: true, reason: "closed" };
}
