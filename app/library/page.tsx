'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Library from '@/components/Library';
import Reader from '@/components/Reader';
import { listChapters, listImages, listWorlds } from '@/lib/db';
import { fixtureChapter } from '@/fixtures/chapter-1';
import { seedFixtureWorld } from '@/fixtures/seed';
import type { StoredChapter, StoredImage, StoredWorld } from '@/lib/types';

/**
 * Client-side throughout: IndexedDB is the only store, so there is nothing for
 * the server to render. View state rather than routes — the library is the home
 * screen and a world opens in place.
 */
export default function Home() {
  const [worlds, setWorlds] = useState<StoredWorld[]>([]);
  const [openWorldId, setOpenWorldId] = useState<string | null>(null);
  /** Set only when a world was just built, so its plates draw without asking. */
  const [autoRenderWorldId, setAutoRenderWorldId] = useState<string | null>(null);
  const [chapters, setChapters] = useState<StoredChapter[]>([]);
  /**
   * Which world `chapters` and `images` were read for. The Reader mounts only
   * once this matches the open world: opening a second book used to mount it
   * on the first book's chapters for a beat — and a freshly made world could
   * auto-draw the previous book's pending plates instead of its own.
   */
  const [loadedWorldId, setLoadedWorldId] = useState<string | null>(null);
  const openWorldIdRef = useRef<string | null>(null);
  const [images, setImages] = useState<Map<string, StoredImage>>(new Map());
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Set once the ?read=long-fall deep link from the landing page is honoured. */
  const deepLinked = useRef(false);

  const refreshWorlds = useCallback(async () => {
    try {
      setWorlds(await listWorlds());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read local storage.');
    } finally {
      setLoaded(true);
    }
  }, []);

  const refreshOpenWorld = useCallback(async (worldId: string) => {
    const loadedChapters = await listChapters(worldId);
    const all = await Promise.all(loadedChapters.map((chapter) => listImages(chapter.id)));
    // A slow read for a book that has since been closed must not land.
    if (openWorldIdRef.current !== worldId) return;
    setChapters(loadedChapters);
    // Every read hands back fresh Blob objects. Drawing refreshes after each
    // plate, so without this the page on screen got a new object URL — and
    // re-decoded its picture — some two dozen times per chapter. An image whose
    // record has not changed keeps the object already showing.
    setImages((previous) =>
      new Map(
        all.flat().map((image) => {
          const old = previous.get(image.id);
          const same =
            old !== undefined &&
            old.status === image.status &&
            old.neuronCost === image.neuronCost &&
            old.promptUsed === image.promptUsed &&
            (old.blob?.size ?? -1) === (image.blob?.size ?? -1);
          return [image.id, same ? old : image];
        }),
      ),
    );
    setLoadedWorldId(worldId);
  }, []);

  // Both effects load from IndexedDB and set state only after an await, so no
  // render cascades — the rule cannot see through the async boundary.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshWorlds();
  }, [refreshWorlds]);

  useEffect(() => {
    openWorldIdRef.current = openWorldId;
    if (openWorldId) {
      refreshOpenWorld(openWorldId).catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'Could not open this story.');
      });
    }
  }, [openWorldId, refreshOpenWorld]);

  /**
   * An open book is a history entry, `/library?book=<id>`. As view state alone,
   * the browser's Back button inside a book left the app for the landing page,
   * and a reload dropped the reader back on the shelf.
   */
  const openBook = useCallback((worldId: string) => {
    setOpenWorldId(worldId);
    const url = `/library?book=${encodeURIComponent(worldId)}`;
    if (window.location.pathname + window.location.search !== url) {
      window.history.pushState({ book: worldId }, '', url);
    }
  }, []);

  function closeBook() {
    setAutoRenderWorldId(null);
    setOpenWorldId(null);
    // Step back over the entry openBook pushed, so Back from the shelf goes
    // where it went before the book was opened; a reloaded book has none.
    if (window.history.state?.book) window.history.back();
    else window.history.replaceState(null, '', '/library');
  }

  useEffect(() => {
    const onPop = () => setOpenWorldId(new URLSearchParams(window.location.search).get('book'));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // A reload inside a book reopens it.
  useEffect(() => {
    const book = new URLSearchParams(window.location.search).get('book');
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (book) setOpenWorldId(book);
  }, []);

  // A ?book= that names no book on this shelf (deleted, or another browser's).
  useEffect(() => {
    // Every path that opens a book refreshes the shelf first, so the world is
    // listed by the time its id is set.
    if (!loaded || !openWorldId || worlds.some((world) => world.id === openWorldId)) return;
    window.history.replaceState(null, '', '/library');
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOpenWorldId(null);
  }, [loaded, openWorldId, worlds]);

  // "read the long fall" on the landing page lands here. Seeding the fixture is
  // local-only and costs no quota, so it can happen without asking — but only
  // once, and only if that world is not already on the shelf.
  useEffect(() => {
    if (!loaded || deepLinked.current) return;
    if (new URLSearchParams(window.location.search).get('read') !== 'long-fall') return;
    deepLinked.current = true;
    window.history.replaceState(null, '', '/library');
    (async () => {
      const shelf = await listWorlds();
      const existing = shelf.find((world) => world.title === fixtureChapter.worldTitle);
      const worldId = existing ? existing.id : await seedFixtureWorld();
      await refreshWorlds();
      openBook(worldId);
    })().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : 'Could not load the fixture world.');
    });
  }, [loaded, refreshWorlds, openBook]);

  async function seedFixture() {
    try {
      const worldId = await seedFixtureWorld();
      await refreshWorlds();
      openBook(worldId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load the fixture world.');
    }
  }

  const openWorld = worlds.find((world) => world.id === openWorldId);

  if (error) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6">
        <h1 className="display mb-3 text-2xl text-[var(--text)]">Your stories couldn’t be opened</h1>
        <p className="text-[1.05rem] leading-relaxed text-[var(--dim)]">
          Story-sim keeps your stories inside this browser, and it couldn’t read them. Private or
          incognito windows sometimes block this — try a normal window, or reload the page.
        </p>
        <details className="mt-5 text-[var(--dimmer)]">
          <summary className="cursor-pointer text-[0.95rem]">Technical details</summary>
          <p className="mt-2 text-[0.9rem] leading-relaxed">{error}</p>
        </details>
      </main>
    );
  }

  if (!loaded) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <p className="text-[1.05rem] text-[var(--dimmer)]">Opening your stories…</p>
      </main>
    );
  }

  if (openWorld && loadedWorldId !== openWorld.id) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <p className="text-[1.05rem] text-[var(--dimmer)]">Opening “{openWorld.title}”…</p>
      </main>
    );
  }

  if (openWorld && chapters.length > 0) {
    return (
      <Reader
        world={openWorld}
        chapters={chapters}
        images={images}
        autoRender={autoRenderWorldId === openWorld.id}
        onClose={closeBook}
        onImagesChanged={async () => {
          // Appending a chapter replaces the world's canon, so the world record
          // has to be re-read too — otherwise the next rule would be reasoned
          // against a stale canon and the compounding would quietly break.
          await Promise.all([refreshWorlds(), refreshOpenWorld(openWorld.id)]);
        }}
      />
    );
  }

  return (
    <Library
      worlds={worlds}
      onOpen={openBook}
      onChanged={refreshWorlds}
      onSeedFixture={seedFixture}
      onCreated={async (worldId) => {
        await refreshWorlds();
        setAutoRenderWorldId(worldId);
        openBook(worldId);
      }}
    />
  );
}
