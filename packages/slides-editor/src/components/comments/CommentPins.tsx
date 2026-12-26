/**
 * Comment pins on the stage: the shared pins, card and composer
 * (`@openartifactsai/editor-kit`, CommentViews.tsx) placed on the slide on
 * stage. Pins sit where the thread was placed (lib/comment-place.ts): at its
 * point of the element, which it follows, or of the slide, else at the
 * element's top-right corner, else at the slide's corner. The shared
 * capture surface turns clicks and drags into slide-coordinate anchors, and
 * draws the marks of the annotation tools (services/annotate.ts) over the slide.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isAncestorPath, samePath, SLIDE_HEIGHT, SLIDE_WIDTH, type NodePath, type Slide } from '@openartifactsai/slides-core';
import { CommentCapture, CommentPins as SharedPins } from '@openartifactsai/editor-kit/react';
import type { Box, PinPlace, Point } from '@openartifactsai/editor-kit';
import { useAgent } from '../../services/agent.ts';
import { useCommentPins } from '../../state/comment-pins.ts';
import { anchorOf, anchorPlace, canComment, elementAnchor, pointAnchor, requestAnchoredComment, slidePage, slidesComments, useComments, type AnchorPart, type SlideAnchor } from '../../services/comments.ts';
import { partFromMarks } from '../../lib/comment-anchor.ts';
import { clipTarget, pinSpot } from '../../lib/comment-place.ts';
import { useDeck } from '../../state/deck.ts';
import { useView } from '../../state/view.ts';
import { elementOf, measure, toSlidePoint } from '../stage/geometry.ts';
import { DRAG_THRESHOLD, hitPath, pickAt, type StageContext } from '../stage/gestures.ts';
import { useStageGesture } from '../stage/store.ts';
import { CommentTargets } from './CommentTargets.tsx';
import { setAnnotateStage } from '../../services/annotate.ts';

/** Where an anchor's pin goes, in slide coordinates, and what became of its element. */
function pinPlace(ctx: StageContext, slide: Slide, anchor: SlideAnchor): PinPlace {
  const { path, state } = anchorPlace(slide, anchor);
  const el = path ? elementOf(ctx.root, path) : null;
  return { world: pinSpot(anchor, slidePage(), el && measure(ctx.root, el, ctx.scale)), state };
}

/** The list item or table cell at a client point inside the picked element (or that element itself), and its owner. */
function partAt(root: HTMLElement, clientX: number, clientY: number, picked: NodePath): { path: NodePath; part: AnchorPart } | null {
  for (const el of document.elementsFromPoint(clientX, clientY)) {
    const at = hitPath(el, root);
    // Boxes that only lay things out let the pick through; so does this search.
    if (!at || !(samePath(at, picked) || isAncestorPath(picked, at))) continue;
    const marked = el.closest('[data-open-artifacts-item], [data-open-artifacts-cell]');
    const path = marked && root.contains(marked) ? hitPath(marked, root) : null;
    const part = marked ? partFromMarks(marked.getAttribute('data-open-artifacts-item'), marked.getAttribute('data-open-artifacts-cell')) : undefined;
    return path && part ? { path, part } : null;
  }
  return null;
}

/** Resolve the same point for clicks, shortcuts and pin drops, including nested tables. */
function slidePointAnchor(ctx: StageContext, slide: Slide, world: Point): SlideAnchor {
  const box = ctx.root.getBoundingClientRect();
  const [x, y] = [box.left + world.x * ctx.scale, box.top + world.y * ctx.scale];
  const path = pickAt(ctx, slide, x, y, []);
  const hit = path ? partAt(ctx.root, x, y, path) : null;
  // On a list item or a cell, the comment names the list or table (even inside a group) and the part.
  if (hit) {
    const precise = pointAnchor(ctx, slide, hit.path, world, hit.part);
    if (precise.item !== undefined || precise.cell !== undefined) return precise;
  }
  return pointAnchor(ctx, slide, path, world);
}

function inPage(point: Point): boolean {
  return point.x >= 0 && point.x <= SLIDE_WIDTH && point.y >= 0 && point.y <= SLIDE_HEIGHT;
}

/** Alt-drag copies an object. Wait for release so a drag never starts a thread as well. */
export function watchCommentClick(ctx: StageContext, down: PointerEvent): void {
  if (!down.altKey || down.shiftKey || down.ctrlKey || down.metaKey || down.pointerType !== 'mouse' || !canComment()) return;
  const at = toSlidePoint(ctx.root, down.clientX, down.clientY, ctx.scale);
  if (!inPage(at)) return;

  const watch = new AbortController();
  const options = { capture: true, signal: watch.signal };
  const stop = (): void => watch.abort();
  const moved = (e: PointerEvent): boolean => e.pointerId !== down.pointerId || Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= DRAG_THRESHOLD;
  for (const name of ['blur', 'pointerdown', 'pointercancel', 'pagehide']) window.addEventListener(name, stop, options);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') stop(); }, options);
  window.addEventListener('pointermove', (e) => { if (moved(e)) stop(); }, options);
  window.addEventListener('pointerup', (e) => {
    stop();
    if (moved(e) || useComments.getState().on || useView.getState().current !== ctx.slideId || !ctx.root.isConnected) return;
    const slide = useDeck.getState().slides[ctx.slideId]?.slide;
    if (slide) requestAnchoredComment(slidePointAnchor(ctx, slide, at));
  }, options);
}

/** The room a card has from the slide's top-left corner to the stage's far edges (screen px). */
function stageRoom(ctx: StageContext): { width: number; height: number } {
  const box = ctx.root.getBoundingClientRect();
  const stage = ctx.root.closest('[data-open-artifacts-stage]')?.getBoundingClientRect();
  return stage ? { width: stage.right - box.left, height: stage.bottom - box.top } : { width: box.width, height: box.height };
}

/** Pins, the active card and the composer for the slide on stage. */
export function CommentPins({ ctx, slide }: { ctx: StageContext; slide: Slide }): ReactNode {
  // Hidden pins stay hidden outside comment mode; the active thread and drafts still show.
  const pinsHidden = useCommentPins((s) => s.hidden);
  const on = useComments((s) => s.on);
  const active = useComments((s) => s.active);
  const allThreads = useComments((s) => s.threads);
  const threads = useMemo(() => (pinsHidden && !on ? allThreads.filter((thread) => thread.id === active) : allThreads), [pinsHidden, on, active, allThreads]);
  const draft = useComments((s) => s.draft);
  const parked = useComments((s) => s.parked);
  const tick = useStageGesture((s) => s.layoutTick);
  const panning = useStageGesture((s) => s.spaceHeld || s.panning);
  const agent = useAgent((s) => s.status);
  const [layout, setLayout] = useState<{ pins: Map<SlideAnchor, PinPlace>; viewport: { width: number; height: number } }>(() => ({
    pins: new Map(),
    viewport: { width: 0, height: 0 },
  }));

  // Pins are measured on the rendered slide, after it laid out.
  useLayoutEffect(() => {
    const pins = new Map<SlideAnchor, PinPlace>();
    for (const thread of threads) {
      const anchor = anchorOf(thread);
      const pin = anchor.slide === ctx.slideId ? pinPlace(ctx, slide, anchor) : null;
      // With its element gone a thread has no pin; opened from the list, its card still needs a place.
      if (pin && (pin.state !== 'orphaned' || thread.id === active)) pins.set(anchor, pin);
    }
    // A comment being written keeps its place, whatever became of its element.
    for (const anchor of [draft, parked?.anchor]) if (anchor?.slide === ctx.slideId) pins.set(anchor, pinPlace(ctx, slide, anchor));
    setLayout({ pins, viewport: stageRoom(ctx) });
  }, [ctx, slide, threads, active, draft, parked, tick]);

  const place = useCallback(
    (anchor: SlideAnchor): PinPlace | null => (anchor.slide === ctx.slideId ? (layout.pins.get(anchor) ?? null) : null),
    [ctx.slideId, layout],
  );
  // A dragged pin lands on the element under its tip, at that point.
  const anchorAt = useCallback(
    (world: Point): SlideAnchor => slidePointAnchor(ctx, slide, world),
    [ctx, slide],
  );
  const camera = useMemo(() => ({ x: 0, y: 0, zoom: ctx.scale }), [ctx.scale]);

  // The annotation tools draw on this slide, at the stage's scale now.
  const stageNow = useRef(ctx);
  stageNow.current = ctx;
  useEffect(() => {
    setAnnotateStage(() => ({ slideId: stageNow.current.slideId, root: stageNow.current.root, scale: stageNow.current.scale }));
    return () => setAnnotateStage(null);
  }, []);

  const areaAnchor = (from: Point, to: Point): SlideAnchor => {
    const clamp = (value: number, limit: number): number => Math.max(0, Math.min(limit, value));
    const x = clamp(Math.min(from.x, to.x), SLIDE_WIDTH);
    const y = clamp(Math.min(from.y, to.y), SLIDE_HEIGHT);
    return elementAnchor(slide, null, { x, y }, {
      w: clamp(Math.max(from.x, to.x), SLIDE_WIDTH) - x,
      h: clamp(Math.max(from.y, to.y), SLIDE_HEIGHT) - y,
    });
  };
  const highlight = (anchor: SlideAnchor): Box | null => {
    if (anchor.x !== undefined && anchor.y !== undefined && anchor.w !== undefined && anchor.h !== undefined) {
      return { x: anchor.x, y: anchor.y, w: anchor.w, h: anchor.h, area: true };
    }
    const { path } = anchorPlace(slide, anchor);
    const element = path && elementOf(ctx.root, path);
    return element ? clipTarget(measure(ctx.root, element, ctx.scale), slidePage(), null) : null;
  };

  return (
    <div data-open-artifacts-comment-ui className="contents">
      <div className="pointer-events-auto contents">
        <CommentCapture comments={slidesComments} enabled panning={panning} camera={() => camera} anchorAt={anchorAt} areaAnchor={areaAnchor} />
      </div>
      <CommentTargets ctx={ctx} slide={slide} />
      <SharedPins<SlideAnchor>
        comments={slidesComments}
        camera={camera}
        viewport={layout.viewport}
        place={place}
        highlight={highlight}
        onMove={(id, tip) => {
          const point = { x: tip.x / ctx.scale, y: tip.y / ctx.scale };
          if (inPage(point)) void slidesComments.move(id, anchorAt(point), { checked: true });
        }}
        agent={{ available: agent.available, name: agent.name, wakesIdle: agent.wakesIdle, ...(agent.unowned ? { unowned: true } : {}), ...(agent.syncedAt ? { syncedAt: agent.syncedAt } : {}), ...(agent.session ? { session: agent.session } : {}) }}
        piles={false}
      />
    </div>
  );
}
