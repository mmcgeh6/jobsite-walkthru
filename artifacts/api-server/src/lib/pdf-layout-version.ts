/**
 * Which build of the PDF renderer produced a stored file.
 *
 * `pdf_revision` answers "has the CONTENT changed since this file was made".
 * This answers "has the RENDERER changed since this file was made". Both are
 * needed, and the second one is the gap that has cost four releases in a row:
 * a report nobody has edited keeps a matching pdf_revision for ever, so a
 * change to how the document is drawn reaches the app immediately and reaches
 * the client's PDF never.
 *
 * The four, all repaired by hand with SQL after the deploy: page duplication
 * (#45), a LOCATION label stranded on its own page (#46), findings ordered by
 * readiness (#47), and dates in the jobsite's timezone (#53). At the time of
 * writing, ten of the eleven reports in production still serve the pre-#53
 * rendering because the eleventh is the only one anyone has edited since.
 *
 * A DIGEST OF THE RENDERER'S SOURCE, NOT A NUMBER SOMEBODY BUMPS. That choice
 * is the whole feature and it is worth being blunt about why. The defect here
 * is not that the codebase lacked a place to record a version; it is that four
 * times running, a person shipped a renderer change without remembering that
 * stored PDFs exist. A hand-incremented counter asks the same person for the
 * same act of memory, and reproduces the bug one release later with more
 * machinery in the way.
 *
 * With a digest, the lazy path and the correct path are the same path.
 * `pdf-layout-version.test.ts` recomputes this value from the renderer's actual
 * bytes and fails when it disagrees, printing the value to paste in. Pasting it
 * is what invalidates every stored PDF, so there is no version of "just make
 * the test pass" that leaves clients holding an old rendering.
 *
 * WHY THIS CONSTANT LIVES IN ITS OWN MODULE, importing nothing. The digest
 * covers everything `pdf-generator.ts` imports, transitively. If the constant
 * sat inside that graph, writing the new value would change the bytes being
 * hashed, which would change the required value, and the test could never be
 * satisfied. The test asserts this file is outside the graph, so a future
 * import of it from the renderer fails with that sentence rather than with an
 * unexplained chase.
 *
 * WHAT IT DOES NOT COVER, stated because a guarantee nobody has bounded is
 * worth nothing:
 *
 *  - Any drawing dependency other than pdfkit. pdfkit's INSTALLED version is in
 *    the digest, including a patch bump, so its own fonts move with it. Nothing
 *    else is: `sharp` and `heic-convert` normalise a photo long before the
 *    render, and the file they produced is already on disk by then.
 *  - The node and pdfkit runtime behaving differently on a different platform.
 *    The digest describes the code, not the machine.
 *  - Anything that changes a report's rendering by changing its DATA rather
 *    than the renderer. That is what pdf_revision is for, and it is only
 *    correct because every writer of report content bumps `revision` in the
 *    same statement.
 *
 * THE DIGEST IS BLUNT IN THE OTHER DIRECTION, and the cost of that is not free.
 * A comment-only edit anywhere in the graph moves it, and `logger.ts` is in the
 * graph purely because the renderer logs a failed image embed, so a change to a
 * log level would rewrite every delivered PDF. An unnecessary re-render is not
 * merely a couple of seconds of pdfkit: it rewrites a document a general
 * contractor may already be holding, under an unchanged revision line. The red
 * team was right that an earlier version of this paragraph called that free.
 *
 * A consequence of that bluntness worth naming, because it now has a new
 * trigger: the FORMATTER is effectively part of this identity. `format:check`
 * is a required CI step, prettier changes its output across minor releases, and
 * six of the files it would reformat are in this graph. So a prettier bump ends
 * in a repo-wide reformat, a moved digest, and every stored PDF rebuilt for no
 * visible change. That is why prettier is pinned to an exact version in the
 * root package.json rather than ranged; treat raising it as a renderer change.
 *
 * It is still the direction to err in. A re-render produces the document the
 * app is showing; a MISSED invalidation leaves a GC acting on a document this
 * system reports as current and knows is not. The rebuild is also no longer
 * destructive in the one case where it used to be: `ensure-fresh-pdf.ts`
 * declines a renderer-only rebuild that came out without pictures the stored file
 * may still have, rather than renaming a poorer document over a better one. It
 * declines on any picture the render dropped, whether the file was missing or
 * present and undrawable.
 *
 * An exclusion list for modules that "obviously do not draw" was considered and
 * rejected. It is a place for the next person to add `report-document.ts, it is
 * only types`, which is exactly the module PR #47 changed the rendering
 * through.
 */
export const PDF_LAYOUT_VERSION = "b74181f2d6ef0406";
