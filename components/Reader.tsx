'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ChainDiagram from './ChainDiagram';
import IndexRail from './IndexRail';
import PlatePage from './PlatePage';
import RenderBar from './RenderBar';
import RuleComposer from './RuleComposer';
import { buildSpreads } from './spreads';
import { imageId, listImages, putChapter, putImage } from '@/lib/db';
import { demoArtwork, demoSeed } from '@/lib/demoArt';
import { chapterStatusForHalt, renderChapter, type HaltReason } from '@/lib/imageQueue';
import { fixtureChapter } from '@/fixtures/chapter-1';
import type { StoredChapter, StoredImage, StoredWorld } from '@/lib/types';

interface Props {
  world: StoredWorld;
  chapters: StoredChapter[];
  images: Map<string, StoredImage>;
  onClose: () => void;
  onImagesChanged: () => void;
  /** True when arriving straight from creating the world: one action, one result. */
  autoRender?: boolean;
}

const SWIPE_THRESHOLD = 48;

export default function Reader({
  world,
  chapters,
  images,
  onClose,
  onImagesChanged,
  autoRender = false,
}: Props) {
  const spreads = useMemo(() => buildSpreads(chapters, images), [chapters, images]);
  const [current, setCurrent] = useState(0);
  /**
   * The reasoning diagram, when the reader has explicitly asked for it. `null`
   * is the normal state: the book opens on plate 1, not on the machinery.
   */
  const [diagram, setDiagram] = useState<{ chapterId: string; highlight?: string } | null>(null);
  /**
   * Every chapter with a render run in flight. A set, not one id: appending a
   * chapter while the last is still drawing starts a second run, and a single
   * id let the first chapter read as idle again — offering a "Draw" button that
   * would start a duplicate pool over the same plates and pay for them twice.
   */
  const [renderingChapterIds, setRenderingChapterIds] = useState<ReadonlySet<string>>(new Set());
  const renderingNow = useRef(new Set<string>());
  const [composing, setComposing] = useState(false);
  const [pendingSpreadKey, setPendingSpreadKey] = useState<string | null>(null);
  const touchStart = useRef<number | null>(null);
  const autoRenderStarted = useRef(false);
  const pendingDraw = useRef<string | null>(null);

  const accent = chapters[0]?.diagramHints.palette[1] ?? '#c9a227';
  const spread = spreads[Math.min(current, spreads.length - 1)];
  const chapter = spread?.chapter ?? chapters[0];
  const diagramChapter = diagram ? chapters.find((c) => c.id === diagram.chapterId) : undefined;
  const movement = spread
    ? spread.chapter.arc?.find(
        (m) => spread.page.index >= m.fromPage && spread.page.index <= m.toPage,
      )
    : undefined;

  const plates = useMemo(
    () => [...images.values()].filter((image) => image.chapterId === chapter?.id),
    [images, chapter?.id],
  );
  const counts = {
    total: chapter?.pages.length ?? 0,
    ready: plates.filter((p) => p.status === 'ready').length,
    refused: plates.filter((p) => p.status === 'refused').length,
    // `generating` outside a live run is a plate orphaned by a closed tab: it
    // still needs a picture, and the next run will draw it.
    pending: plates.filter(
      (p) => p.status === 'pending' || p.status === 'failed' || p.status === 'generating',
    ).length,
  };

  const draw = useCallback(
    async (target: StoredChapter) => {
      if (renderingNow.current.has(target.id)) return;
      renderingNow.current.add(target.id);
      setRenderingChapterIds(new Set(renderingNow.current));
      try {
        const stored = await listImages(target.id);
        await putChapter({
          ...target,
          status: 'rendering',
          haltedAt: undefined,
          haltMessage: undefined,
          haltKind: undefined,
        });

        const summary = await renderChapter(target, stored, {
          onProgress: () => onImagesChanged(),
        });

        await putChapter({
          ...target,
          status: chapterStatusForHalt(summary.halt),
          haltedAt: summary.halt?.kind === 'quota' ? Date.now() : undefined,
          haltMessage: summary.halt?.message,
          haltKind: summary.halt?.kind,
        });
      } finally {
        renderingNow.current.delete(target.id);
        setRenderingChapterIds(new Set(renderingNow.current));
        onImagesChanged();
      }
    },
    [onImagesChanged],
  );

  // Creating a world or adding a rule draws the plates: one action, one result.
  useEffect(() => {
    if (!autoRender || autoRenderStarted.current || !chapter) return;
    const hasPending = [...images.values()].some(
      (image) => image.chapterId === chapter.id && image.status === 'pending',
    );
    if (!hasPending) return;
    autoRenderStarted.current = true;
     
    draw(chapter);
  }, [autoRender, chapter, images, draw]);

  // A freshly appended chapter: jump to its first plate, then draw it.
  useEffect(() => {
    if (!pendingSpreadKey) return;
    const target = spreads.findIndex((s) => s.key === pendingSpreadKey);
    if (target < 0) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCurrent(target);
    setPendingSpreadKey(null);

    const chapterId = pendingDraw.current;
    pendingDraw.current = null;
    const targetChapter = chapters.find((c) => c.id === chapterId);
    if (targetChapter) draw(targetChapter);
  }, [pendingSpreadKey, spreads, chapters, draw]);

  const go = useCallback(
    (delta: number) => {
      setCurrent((index) => Math.min(spreads.length - 1, Math.max(0, index + delta)));
    },
    [spreads.length],
  );

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // Keys typed into a field belong to the field: arrow keys move the caret
      // in the next-chapter box, they do not turn pages. Modified keys belong
      // to the browser (Alt+← is Back).
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }

      // The diagram is a detour, not a page. Turning keys do nothing there, and
      // Escape steps back to the plate you left rather than out of the book.
      if (diagram) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setDiagram(null);
        }
        return;
      }
      switch (event.key) {
        case 'ArrowRight':
        case 'PageDown':
          event.preventDefault();
          go(1);
          break;
        case 'ArrowLeft':
        case 'PageUp':
          event.preventDefault();
          go(-1);
          break;
        case 'Home':
          event.preventDefault();
          setCurrent(0);
          break;
        case 'End':
          event.preventDefault();
          setCurrent(spreads.length - 1);
          break;
        case 'Escape':
          // Not while the composer is open: closing the book there would
          // abandon a chapter mid-write, and its plates would never auto-draw.
          if (!composing) onClose();
          break;
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, onClose, spreads.length, diagram, composing]);

  function openPage(chapterId: string, pageIndex: number) {
    const target = spreads.findIndex((s) => s.key === `${chapterId}:${pageIndex}`);
    if (target >= 0) {
      setDiagram(null);
      setCurrent(target);
    }
  }

  function openChain(chapterId: string, effectId?: string) {
    setDiagram({ chapterId, highlight: effectId });
  }

  /** One refused picture, sent back through the pool on its own. */
  async function retryPlate(target: StoredChapter, image: StoredImage) {
    await putImage({ ...image, status: 'pending', failureCode: undefined, failureMessage: undefined });
    await draw(target);
  }

  /** Fixture tooling: judge the plate layout without spending neurons. */
  async function fillDemoArtwork() {
    if (!chapter) return;
    for (const page of chapter.pages) {
      const id = imageId(chapter.id, page.index);
      const existing = images.get(id);
      const refused = page.index === 7;
      await putImage({
        id,
        chapterId: chapter.id,
        pageIndex: page.index,
        blob: refused
          ? null
          : demoArtwork(demoSeed(chapter.id, page.index), chapter.diagramHints.palette, page.shotType),
        seed: existing?.seed ?? demoSeed(chapter.id, page.index),
        promptUsed: existing?.promptUsed ?? '',
        status: refused ? 'refused' : 'ready',
        neuronCost: 0,
      });
    }
    onImagesChanged();
  }

  async function clearArtwork() {
    if (!chapter) return;
    for (const page of chapter.pages) {
      const id = imageId(chapter.id, page.index);
      const existing = images.get(id);
      await putImage({
        id,
        chapterId: chapter.id,
        pageIndex: page.index,
        blob: null,
        seed: existing?.seed ?? 0,
        promptUsed: existing?.promptUsed ?? '',
        status: 'pending',
        neuronCost: 0,
      });
    }
    await putChapter({
      ...chapter,
      status: 'rendering',
      haltedAt: undefined,
      haltMessage: undefined,
      haltKind: undefined,
    });
    onImagesChanged();
  }

  const isRendering = chapter ? renderingChapterIds.has(chapter.id) : false;
  const halt: HaltReason | null =
    chapter?.status === 'halted_quota'
      ? { kind: 'quota', message: chapter.haltMessage ?? '' }
      : chapter?.status === 'halted_error'
        ? {
            kind: chapter.haltKind === 'config' || chapter.haltKind === 'systemic' ? chapter.haltKind : 'error',
            message: chapter.haltMessage ?? '',
          }
        : null;

  return (
    <div
      className="flex min-h-dvh flex-col bg-[var(--ink)]"
      style={{ ['--accent' as string]: accent }}
      onTouchStart={(e) => {
        touchStart.current = e.changedTouches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        const start = touchStart.current;
        const end = e.changedTouches[0]?.clientX;
        if (start === null || end === undefined) return;
        const delta = end - start;
        if (Math.abs(delta) > SWIPE_THRESHOLD) go(delta < 0 ? 1 : -1);
        touchStart.current = null;
      }}
    >
      <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-[var(--hair)] px-4 py-2 sm:px-6">
        <div className="flex min-w-0 items-center gap-3 sm:gap-5">
          <button type="button" onClick={onClose} className="btn-quiet shrink-0 no-underline hover:underline">
            ← Your stories
          </button>
          <h1 className="display truncate text-xl text-[var(--text)]">{world.title}</h1>
        </div>
        {!composing && (
          <button type="button" onClick={() => setComposing(true)} className="btn">
            + Add a chapter
          </button>
        )}
      </header>

      {composing && (
        <div className="border-b border-[var(--hair)] px-4 py-6 sm:px-6">
          <div className="mx-auto max-w-3xl">
            <RuleComposer
              target={{ mode: 'append', world, chapterNumber: chapters.length + 1 }}
              onCancel={() => setComposing(false)}
              onDone={() => {
                const chapterId = `${world.id}:${chapters.length + 1}`;
                pendingDraw.current = chapterId;
                setPendingSpreadKey(`${chapterId}:1`);
                setComposing(false);
                onImagesChanged();
              }}
            />
          </div>
        </div>
      )}

      {chapter && (
        <RenderBar
          {...counts}
          offerSamples={world.title === fixtureChapter.worldTitle}
          devTools={process.env.NODE_ENV !== 'production'}
          phase={isRendering ? 'rendering' : halt ? 'halted' : 'idle'}
          halt={halt}
          haltedAt={chapter.haltedAt}
          hasArtwork={plates.some((p) => p.blob !== null)}
          onRender={() => draw(chapter)}
          onDemo={fillDemoArtwork}
          onClearArtwork={clearArtwork}
        />
      )}

      <main className="flex flex-1 items-center justify-center px-4 py-4 sm:px-6">
        {diagramChapter ? (
          <div className="h-full w-full max-w-6xl">
            <ChainDiagram
              chapter={diagramChapter}
              priorCanon={diagramChapter.priorCanon}
              onOpenPage={(pageIndex) => openPage(diagramChapter.id, pageIndex)}
              highlightEffectId={diagram?.highlight}
            />
          </div>
        ) : spread ? (
          <PlatePage
            page={spread.page}
            effect={spread.effect}
            image={
              // "Drawing this picture…" only while a run is actually drawing it;
              // a plate orphaned by a closed tab is simply not drawn yet.
              spread.image?.status === 'generating' && !renderingChapterIds.has(spread.chapter.id)
                ? { ...spread.image, status: 'pending' }
                : spread.image
            }
            onOpenChain={(effectId) => openChain(spread.chapter.id, effectId)}
            onRetry={
              spread.image?.status === 'refused' && renderingChapterIds.size === 0
                ? () => retryPlate(spread.chapter, spread.image!)
                : undefined
            }
          />
        ) : null}
      </main>

      <footer className="grid grid-cols-[1fr_auto_1fr] items-center gap-x-4 gap-y-3 border-t border-[var(--hair)] px-4 py-3 sm:px-6">
        {/* The spine: every page as a bar, filled once its picture exists. It
            doubles as an at-a-glance status display, so it stays — but the
            plainly labelled buttons beside it are the way to turn pages. */}
        <div className="hidden min-w-0 overflow-x-auto md:block">
          {!diagram && (
            <IndexRail
              spreads={spreads}
              current={current}
              onSelect={(index) => {
                setDiagram(null);
                setCurrent(index);
              }}
            />
          )}
        </div>

        {diagram ? (
          <div className="col-span-3 flex justify-center md:col-span-1 md:col-start-2">
            <button type="button" onClick={() => setDiagram(null)} className="btn-primary">
              ← Back to the story
            </button>
          </div>
        ) : (
          <div className="col-span-3 flex items-center justify-center gap-3 md:col-span-1 md:col-start-2">
            <button
              type="button"
              onClick={() => go(-1)}
              disabled={current === 0}
              className="btn"
              title="Previous page (← key)"
            >
              ← <span className="sr-only sm:not-sr-only">Back</span>
            </button>
            <p className="min-w-[7.5rem] text-center text-[0.98rem] tabular-nums text-[var(--dim)]" aria-live="polite">
              {chapters.length > 1 && `Ch. ${spread?.chapter.number} · `}Page {spread?.page.index} of{' '}
              {spread?.chapter.pages.length}
            </p>
            <button
              type="button"
              onClick={() => go(1)}
              disabled={current >= spreads.length - 1}
              className="btn-primary"
              title="Next page (→ key)"
            >
              <span className="sr-only sm:not-sr-only">Next</span> →
            </button>
          </div>
        )}

        <div className="col-span-3 flex items-center justify-center gap-4 md:col-span-1 md:justify-end">
          {/* Which part of the story this page belongs to. The pacing is
              chosen per story, so naming it is how the reader feels the shape
              rather than just a row of pages. */}
          {!diagram && movement && (
            <p className="hidden text-[0.95rem] italic text-[var(--accent)] xl:block">{movement.label}</p>
          )}
          {/* The way in to the reasoning: available, plainly labelled, and
              never the thing you land on. */}
          {!diagram && chapter && (
            <button type="button" onClick={() => openChain(chapter.id)} className="btn-quiet text-[0.95rem]">
              How this world works
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
