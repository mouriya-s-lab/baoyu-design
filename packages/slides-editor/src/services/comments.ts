/**
 * Comments on the deck: the Slides adapter of the shared comments controller
 * (`@openartifactsai/editor-kit`, comments.ts). The host stores the threads;
 * this file says what a slide anchor is and where it points. A thread is
 * anchored to:
 * - a whole slide (`{slide}`),
 * - an element of a slide (`{slide, el}`, `el` being its view-context id),
 * - a point on an element or the slide (`{slide, el?, x, y}` in slide px),
 * - an area drawn on the slide (`{slide, x, y, w, h}`),
 * - or the whole artifact (`{}`).
 * A point dropped on a list item or a table cell also records which one
 * (`item`, `cell`); anchors written without them read as before. An element
 * without an id is found again by its print (slides-core, comment-prints.ts)
 * when its slide was written anew.
 *
 * Comment mode (C, or the Shell's Comment button) turns clicks on the stage
 * into new threads, and its toolbar draws marks on the slide that are posted
 * with a comment (services/annotate.ts); the list shows every thread.
 * Unresolved counts appear on slide thumbnails.
 */

import { uiFormat, uiText } from '../i18n/locale.ts';
import { SLIDE_HEIGHT, SLIDE_WIDTH, type NodePath, type Rect, type Slide } from '@openartifactsai/slides-core';
import type { CommentThread, JsonRecord } from '@openartifactsai/runtime';
import { canSendComment, createComments, type AnchorState } from '@openartifactsai/editor-kit';
import { toast } from '@openartifactsai/ui';
import { deckOrder, useDeck } from '../state/deck.ts';
import { useView } from '../state/view.ts';
import { useAgent } from './agent.ts';
import { maybeSession } from './session.ts';
import { endShow } from './show.ts';
import { slidesAnnotate, slidesPlace, stageOf, type AnnotateStage } from './annotate.ts';
import { elementOf, measure, toSlidePoint } from '../components/stage/geometry.ts';
import { keepInside, type Spot } from '../lib/comment-place.ts';
import { anchoredElement, anchorLocation, describeAnchor, makeAnchor, readAnchor, type AnchorPart, type SlideAnchor } from '../lib/comment-anchor.ts';

export type { AnchorPart, SlideAnchor } from '../lib/comment-anchor.ts';

/** True when this viewer is a commenter or more. */
const commenter = (): boolean => {
  const s = maybeSession();
  return Boolean(s?.shell && s.viewer.role !== 'viewer');
};

/** The deck's comments. */
export const slidesComments = createComments<SlideAnchor>({
  labels: { uiText, uiFormat },
  parse: parseAnchor,
  serialize: (anchor) => JSON.stringify(anchor),
  label: (anchor) => anchorLabel(anchor),
  location: (anchor) => locationOf(anchor),
  // The element (or area) and the slide's pixels, in the shape every type shares.
  place: (anchor) => slidesPlace(anchor),
  state: (anchor) => {
    const slide = anchor.slide ? useDeck.getState().slides[anchor.slide]?.slide : undefined;
    return slide ? anchorPlace(slide, anchor).state : 'ok';
  },
  // Comment mode draws on the slide on stage (services/annotate.ts).
  annotate: slidesAnnotate,
  reveal: (anchor) => revealAnchor(anchor),
  canComment: commenter,
  canSendToAgent: () => commenter() && canSendComment(maybeSession(), useAgent.getState().status),
  canRemove: () => maybeSession()?.canRemoveComments ?? false,
  agentName: () => useAgent.getState().status.name,
  agentWakesIdle: () => useAgent.getState().status.wakesIdle,
  agentUnowned: () => useAgent.getState().status.unowned,
  agentSyncedAt: () => useAgent.getState().status.syncedAt,
  onModeChange(on) {
    if (on) useView.getState().endTextEdit();
  },
  noun: 'deck',
  maxThreads: 200,
  notify: (message) => toast.add(message),
  // The whole deck (no slide): no pin; written from the "All comments" panel.
  wholeArtifact: () => ({}),
  parksDrafts: true,
});

/** The comments store. */
export const useComments = slidesComments.store;

/** True when this viewer may write comments (commenters and up). */
export const canComment = slidesComments.canComment;

/** The All comments panel was opened with comment mode (Comment in the toolbar, or C), so it closes with it. */
let listWithMode = false;

/** Comment mode on with the All comments panel open, or both off (Comment in the toolbar, and C). */
export function setCommenting(on: boolean): void {
  if (on && !canComment()) return;
  listWithMode = on;
  useComments.getState().setListOpen(on);
  // The Shell owns comment mode (its own button shows it too) and hands the change back.
  maybeSession()?.shell?.requestCommentMode(on);
}

// While comment mode is on the annotation toolbar stands where Comment was; its Close ends the mode, and the panel
// Comment opened goes with it, as Comment again would have closed both.
useComments.subscribe((next, prev) => {
  if (!prev.on || next.on || !listWithMode) return;
  listWithMode = false;
  if (next.listOpen) next.setListOpen(false);
});

/** Ask the frame to enter comment mode at the selected slide or element. */
export function requestAnchoredComment(anchor: SlideAnchor): void {
  if (canComment()) maybeSession()?.shell?.requestCommentMode(true, JSON.stringify(anchor));
}

/** Loads the threads and keeps them current. */
export async function startComments(): Promise<void> {
  const host = maybeSession();
  if (host?.shell) await slidesComments.start(host.comments);
}

/** Reads a stored anchor; anything unreadable is the whole deck. */
export function parseAnchor(text: string): SlideAnchor {
  return readAnchor(text);
}

/** Reads a thread's anchor. */
export const anchorOf = slidesComments.anchorOf;

/** Unresolved thread counts by slide id. */
export function openCounts(threads: readonly CommentThread[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (thread.status !== 'open') continue;
    const slide = anchorOf(thread).slide;
    if (slide) counts.set(slide, (counts.get(slide) ?? 0) + 1);
  }
  return counts;
}

/** The element an anchor is on now, and what became of it: a thread whose element is gone is in the list only. */
export function anchorPlace(slide: Slide, anchor: SlideAnchor): { path: NodePath | null; state: AnchorState } {
  const { path, state } = anchoredElement(slide, anchor);
  return { path, state: state === 'gone' ? 'orphaned' : state === 'moved' ? 'moved' : 'ok' };
}

/** A short label of an anchor: `Slide 3 › Text "Q3 revenue"`. */
export function anchorLabel(anchor: SlideAnchor): string {
  if (!anchor.slide) return describeAnchor(anchor, undefined, 0);
  const deck = useDeck.getState();
  return describeAnchor(anchor, deck.slides[anchor.slide]?.slide, deckOrder(deck).indexOf(anchor.slide) + 1);
}

/** The anchor of an element (and an optional point on it, and the list item or table cell there). */
export function elementAnchor(slide: Slide, path: NodePath | null, point?: { x: number; y: number }, area?: { w: number; h: number }, part?: AnchorPart, box?: Rect): SlideAnchor {
  return makeAnchor(slide, path, point, area, part, box);
}

/** The slide's own box, in slide pixels. */
export const slidePage = (): Rect => ({ x: 0, y: 0, w: SLIDE_WIDTH, h: SLIDE_HEIGHT });

/** The anchor of a comment put at a point (slide px) of an element as `stage` draws it, or of the slide: kept on the slide, then on the element. */
export function pointAnchor(stage: Pick<AnnotateStage, 'root' | 'scale'>, slide: Slide, path: NodePath | null, point: Spot, part?: AnchorPart): SlideAnchor {
  const drawn = path ? elementOf(stage.root, path) : null;
  const box = drawn ? measure(stage.root, drawn, stage.scale) : undefined;
  const at = box ? keepInside(point, slidePage(), box) : keepInside(point, slidePage());
  return elementAnchor(slide, path, at, undefined, part, box);
}

/** The anchor of a comment asked for where the stage was pressed (`press`, client px): that point, when the slide is on stage. */
export function pressedAnchor(slide: Slide, path: NodePath | null, press: Spot | null): SlideAnchor {
  const stage = press ? stageOf(slide.id) : null;
  if (!press || !stage) return elementAnchor(slide, path);
  return pointAnchor(stage, slide, path, toSlidePoint(stage.root, press.x, press.y, stage.scale));
}

/** Location details the agent reads alongside the label. */
function locationOf(anchor: SlideAnchor): JsonRecord {
  const deck = useDeck.getState();
  const slide = anchor.slide ? deck.slides[anchor.slide]?.slide : undefined;
  return anchorLocation(anchor, slide, anchor.slide ? deckOrder(deck).indexOf(anchor.slide) + 1 : 0);
}

/** Brings an anchor's slide on stage (the card opens after it). */
function revealAnchor(anchor: SlideAnchor): void {
  const view = useView.getState();
  if (anchor.slide && useDeck.getState().slides[anchor.slide]) {
    endShow();
    if (view.mode !== 'edit') view.setMode('edit');
    view.showSlide(anchor.slide);
  }
}
