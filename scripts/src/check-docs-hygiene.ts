/**
 * Hygiene checks on committed documentation and comments.
 *
 * WHY THIS EXISTS. Everything committed here is read by people who did not
 * write it, on machines that are not the author's, sometimes years later.
 * Three things break that, and all three are invisible to `typecheck`, to
 * `test`, and to every other gate in this repo, because none of them is a
 * type error and none of them makes anything fail:
 *
 *   1. A path into somebody's home directory. `/home/alice/notes/x.md` names
 *      a laptop and an account. Nobody else can open it, and half the time the
 *      account it names stopped touching the repo months ago.
 *   2. A link to a file that is not in the repository. `CLAUDE.md` told
 *      every reader to open `plans/README.md`; that file had never been
 *      tracked, so a fresh clone followed a dead link out of the first document
 *      anyone opens.
 *   3. An authoring-process report pasted into a document. Round counts,
 *      reviewer tallies, effort estimates. It describes how a document came to
 *      be written rather than what was decided, it goes stale the moment the
 *      tooling changes, and it means nothing to a reader who was not there.
 *
 * The rule of thumb when this fails: KEEP THE REASONING, DROP THE SCAFFOLDING.
 * Rewrite "both reviewers flagged the loop as non-atomic" to "the loop is
 * non-atomic" and the reader has lost nothing.
 *
 * WHAT THIS CANNOT DO, so it is still worth reading your own diff. It sees
 * files, and a repository has three other surfaces that outlive them: the commit
 * message, the pull request body and the branch name. Those are not reachable from
 * here, and they are the expensive ones, because a file is fixed with a commit and
 * history is fixed only by rewriting history. `check-pr-hygiene.ts` reads all three,
 * from the same rule table rather than a copy. It also cannot recognise the
 * NAME of whichever tool wrote a document. Those names are not enumerable
 * without pinning today's toolchain into a file that will outlive it, so a
 * document that says "ran <some tool> at this step" passes here and is still
 * noise. Same fix as everything else: say what was decided, not what ran.
 *
 * TWO WAYS THIS FAILS, and both are designed against.
 *
 *   IT CAN FAIL OPEN, reporting clean while the leak ships. That is the shape
 *   this repository has already been bitten by: the mobile gate exited 0 on ten
 *   consecutive runs that checked nothing, and every one was read as a pass.
 *   Hence, here: an empty scan exits 2 rather than 0, the printed number is
 *   files actually READ rather than files listed, a file that was listed and
 *   never opened is printed rather than skipped in silence, the file list is
 *   pinned to the repository root so a run from a subdirectory cannot report a
 *   clean full pass, the entry-point guard resolves symlinks on both sides so
 *   an invocation through a symlinked path cannot skip `main()` entirely, and
 *   `scan()` takes its reader by injection so the selection is testable.
 *
 *   IT CAN ALSO FAIL CLOSED, flagging ordinary prose and blocking a pull
 *   request that was fine. That is the WORSE failure here, because this runs
 *   over every tracked file inside the required CI job, so a single bad match
 *   blocks every open pull request in the repository at once, and a rule
 *   people cannot live with gets deleted, and then it catches nothing at all.
 *   Hence: every rule is narrow and carries its own message, paths that name a
 *   container or a CI runner rather than a person are allowed, patterns whose
 *   words mean something else in this codebase carry a `context` gate that
 *   must ALSO match, and any single line can opt out with a stated reason:
 *
 *       Some line mentioning /home/alice/x/  <!-- docs-hygiene-ignore: pasted verbatim from the vendor's bug report -->
 *
 *   The reason is REQUIRED. An opt-out with no reason suppresses nothing,
 *   because a bare marker is how a rule quietly stops applying.
 *
 * Usage: pnpm --filter @workspace/scripts run check:docs-hygiene
 * Exit 0 clean, 1 violations found, 2 nothing was checked.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./is-main-module.js";

/**
 * The two files that hold the patterns. They are full of the very strings
 * every rule looks for, so scanning them reports the rules as violations of
 * themselves. Excluded by path rather than by a marker, because a marker in
 * here would have to be one of the strings too.
 */
export const SELF = "scripts/src/check-docs-hygiene.ts";
const SKIP: ReadonlySet<string> = new Set([
  SELF,
  SELF.replace(/\.ts$/, ".test.ts"),
  // The sibling gate for the surfaces this one cannot see, and its test. Both are
  // skipped for the same reason as the two above: a rule table and a fixture set are
  // made of quotations of what the rules forbid. Nothing else belongs in this set.
  "scripts/src/check-pr-hygiene.ts",
  "scripts/src/check-pr-hygiene.test.ts",
]);

/** Anything that is not readable as UTF-8 text, plus assets that are never prose. */
const BINARY =
  /\.(png|jpe?g|gif|webp|avif|ico|pdf|docx|xlsx|woff2?|ttf|otf|eot|zip|gz|mp4|mov|wasm)$/i;

/**
 * A URL's path is not a machine path, however much `/Users/kate/` inside a
 * GitHub blob link looks like one. Stripping them before the path rule runs is
 * simpler than a lookbehind and it is obvious what it does.
 */
const URLS = /\bhttps?:\/\/\S+/g;

/**
 * Homes that name a container image or a CI runner rather than a person.
 * `/home/node` is the official node image's WORKDIR and `/home/runner/work` is
 * the canonical GitHub Actions workspace, so both turn up in Dockerfiles and in
 * any pasted CI log. They are portable, and flagging them is how this gate gets
 * switched off.
 */
const SHARED_HOMES =
  /^(?:\/home\/(?:node|runner|app|ubuntu)\/|\/Users\/Shared\/)/;

/**
 * Dotfile roots that carry no identity: the XDG cache and data directories are
 * the same path on every machine and name no person and no proprietary tool, so
 * `~/.cache/ms-playwright` is a genuinely portable instruction and must not be
 * flagged.
 *
 * `~/.config` is deliberately NOT on this list even though it is the third XDG
 * directory. It is where tools keep credentials and account state, so a path
 * into it is far more likely to be about one person's account than about a
 * location any reader can use.
 */
const PORTABLE_DOTDIRS = /^~\/\.(?:cache|local)\//;

/** Opt out of one line, with a stated reason. No reason, no suppression. */
const IGNORE = /docs-hygiene-ignore:[^\S\n]*[A-Za-z0-9]/;

/**
 * A fenced code block delimiter: ``` or ~~~, then whatever follows it. The
 * second group is the info string, and it is captured rather than discarded
 * because an opening fence may carry one and a CLOSING fence may not.
 */
const FENCE = /^(?:\s{0,3}>\s?)*\s{0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Blank out inline code spans, so a document that SHOWS link syntax is not read
 * as containing links.
 *
 * Documentation about links is exactly the documentation this gate runs over,
 * and a line explaining that a link is written as a bracketed label followed by
 * a parenthesised target has to be able to say so with an example. Without
 * this, that example is a dead link and the required job goes red over a file
 * that is correct, which is the fail-closed direction.
 *
 * Replaced with spaces rather than removed, so a reported column would still
 * line up and the excerpt keeps its shape. The backtick-run rule is CommonMark's
 * simple case, a run of N backticks closed by a run of N: nested runs of
 * different lengths are rarer than the false positives this removes, and the
 * per-line opt out covers what is left.
 */
export function stripCodeSpans(line: string): string {
  return line.replace(/(`+)(?:(?!\1)[\s\S])*?\1/g, (m) => " ".repeat(m.length));
}

/**
 * Split text into lines on the whole line-break set, not on `\n` alone.
 *
 * A trailing `\r` is invisible in every assertion here and disables fenced
 * block detection completely: `.` does not match `\r` and a non-multiline `$`
 * only matches end of string, so `FENCE`'s trailing `(.*)$` fails on every
 * fence line in a CRLF document. Measured on one identical file: LF found the
 * fence and reported nothing, CRLF found no fence and reported a dead link that
 * was sitting inside a code sample.
 *
 * That is the fail-CLOSED direction, in the required job, on a file a Windows
 * checkout produces by default, because `core.autocrlf=true` is Git for
 * Windows' default. It would be red for one contributor and green in CI, which
 * is the hardest kind of red to believe.
 *
 * `.gitattributes` now normalises line endings on the way in, so this should
 * not arrive from a commit. It is still handled here rather than assumed away:
 * that file binds what git writes, and this reads whatever is on disk.
 */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * The longest line the link scan will look at.
 *
 * `INLINE_LINK` has to rescan a run of unmatched `[` from every position, so
 * cost is quadratic in the length of one line. Measured end to end: a single
 * tracked file holding one 300,000 character line of `[` took 36.5 seconds,
 * and the curve is a clean 4x per doubling, so roughly a megabyte on one line
 * reaches the CI job's own timeout. `verify` is a required check, so one such
 * file blocks every open pull request, which is exactly the fail-closed
 * outcome the rules are kept narrow to avoid.
 *
 * The label quantifier below is bounded as well. Either alone would do; both
 * are here because the bound is the cheap structural fix and the cap is the one
 * that still holds if someone widens the quantifier later. The longest line in
 * any tracked Markdown file today is 367 characters.
 */
const MAX_LINK_SCAN_LINE = 4000;

export interface Violation {
  file: string;
  line: number;
  rule: string;
  message: string;
  excerpt: string;
}

/**
 * The cap on any single piece of file content this program prints.
 *
 * Its output lands in an Actions log that anybody with repository access can
 * read and that is retained indefinitely, so the sibling gate states the rule
 * plainly: never print file content. This one prints an excerpt because naming
 * the offending text is most of what makes a report actionable, and the
 * divergence is paid for by bounding every path that content can take.
 *
 * Both paths, not just the obvious one. The excerpt was capped from the start;
 * the dead-link MESSAGE interpolated an unbounded link target twice and was
 * measured emitting a single 8,155 character line.
 */
const MAX_ECHO = 100;

/** Bound one piece of file content before it reaches an operator's screen. */
export function clamp(text: string, limit = MAX_ECHO): string {
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

export interface Rule {
  id: string;
  /** Markdown only, or every tracked text file? */
  docsOnly: boolean;
  pattern: RegExp;
  /** Strip absolute URLs before matching, so a link's path is not read as a machine path. */
  stripUrls?: boolean;
  /** A match of this against the MATCHED TEXT is allowed through. */
  allow?: RegExp;
  /** When present, must ALSO match the line. For patterns whose words mean something else here. */
  context?: RegExp;
  /**
   * Whole files this rule may never fire in. NOT a softer per-line ignore: it is for
   * the handful of files whose entire purpose is to carry the thing a rule forbids,
   * where a per-line ignore on each line would be noise hiding the one line worth
   * reading. A file belongs here only when the rule's subject is the file's job.
   */
  exceptIn?: readonly string[];
  message: string;
}

/**
 * One rule per thing being looked for, each with its own message, so a report
 * says which rule fired rather than pointing at one 300-character alternation.
 *
 * Rules are NOT mutually exclusive and a line can legitimately report twice.
 * `<!-- restore point: ~/.sometool/x -->` is both a scratch pointer and a path
 * into somebody's account, and saying so twice is more useful than picking one,
 * because the two have different fixes. Two entries mean two things to do, not
 * two problems.
 *
 * The dead-link rule is not here: it needs the set of tracked files to decide,
 * which is not a property of a single line, so it lives in `deadLinksIn`.
 */
/**
 * Files that must stay small, and why smallness is a property worth gating.
 *
 * `CLAUDE.md` is read IN FULL at the start of every working session, so what earns a
 * place in it is what a reader needs BEFORE touching the code. A file like that does
 * not fail loudly when it grows: it just quietly costs every session more, and the
 * rules a reader actually needed get buried among the essays.
 *
 * THE NUMBER IS EVIDENCE, NOT TASTE. This file was 96,553 characters when the ceiling
 * went in, and eleven long entries under one heading were 65% of it. Moving those to
 * `docs/GOTCHAS.md`, verbatim, left 44,661. The ceiling sits above that with room to
 * write, and well below where it was.
 *
 * A sibling repository learned the other half: it was measured clean, shipped without
 * a ceiling, and was back to 21 violations eight days later. A limit nobody enforces
 * is a preference.
 *
 * RAISING A CEILING IS LEGITIMATE. Do it in a commit that says what grew and why it
 * has to live in a file that is read in full.
 */
export const SIZE_CEILINGS: ReadonlyMap<
  string,
  { maxChars: number; remedy: string }
> = new Map([
  [
    "CLAUDE.md",
    {
      maxChars: 60_000,
      remedy:
        "This file is read in full at the start of every session. Move the long " +
        "entry to docs/GOTCHAS.md and leave the rule here, one line, linking to it.",
    },
  ],
]);

const decode = (encoded: string): string =>
  Buffer.from(encoded, "base64").toString("utf8");

/**
 * The words the rules below refuse, as the alternations they are spliced into.
 * They are decoded at load time rather than written out because this file is
 * committed too, and spelled here they would be exactly what the rules remove
 * from every other file.
 */
export const VOCABULARY = {
  commands: decode(
    "cmV2aWV3fGNvZGV4fHFhfGF1dG9wbGFufGxlYXJufHNoaXB8Y2FyZC1lc3RpbWF0ZXxvZmZpY2UtaG91cnN8aW52ZXN0aWdhdGU=",
  ),
  fileCommands: decode("Y29udGV4dC1zYXZlfGRvY3VtZW50LXJlbGVhc2U="),
  stack: decode("Z3N0YWNrfHN1cGVycG93ZXJz"),
  bots: decode("Y29kZXJhYmJpdHxncmVwdGlsZQ=="),
  botConfig: decode("LmNvZGVyYWJiaXQueWFtbA=="),
  phases: decode("Y2VvfGR4"),
  creditSubjects: decode(
    "Y29kZXh8Y29kZXJhYmJpdHxncmVwdGlsZXxyZWRccyt0ZWFtfGFkdmVyc2FyaWFsfHNwZWNpYWxpc3RzP3xkZXNpZ25ccytyZXZpZXd8ZW5nKD86aW5lZXJpbmcpP1xzK3Jldmlld3xjZW9ccytyZXZpZXd8ZHhccytyZXZpZXd8d2ViXHMraW50ZXJmYWNlXHMrZ3VpZGVsaW5lc3xyZXZpZXdzP3xhcGktY29udHJhY3R8ZGF0YS1taWdyYXRpb24=",
  ),
  creditFillers: decode(
    "cmV2aWV3ZWR8cmV2aWV3cz98Zm91bmR8Y2F1Z2h0fGZsYWdnZWR8Y29ycmVjdGVkfGFjY2VwdGVkfHJlamVjdGVkfGJ5fHBlcnx0aGV8YXxhbnx0aGVufGFuZHxwbHVzfGluZGVwZW5kZW50bHl8cGFzc3xyb3VuZHx0d2ljZXxyZWxlYXNlfG9ufGlufHBsYW58ZGlmZnxyZWxlYXNlLXRyYWlufGFsbHxtdXRhdGlvbnxjb2RleHxjb2RlcmFiYml0fENMSXxncmVwdGlsZXxyZWR8dGVhbXxhZHZlcnNhcmlhbHxbYS16LV0qc3BlY2lhbGlzdHM/fGRlc2lnbnxlbmd8ZW5naW5lZXJpbmd8Y2VvfGR4fHdlYnxpbnRlcmZhY2V8Z3VpZGVsaW5lc3x0ZXN0aW5nfHNlY3VyaXR5fG1haW50YWluYWJpbGl0eXxwZXJmb3JtYW5jZXxhcGktY29udHJhY3R8ZGF0YS1taWdyYXRpb258UFxk",
  ),
} as const;

export const RULES: readonly Rule[] = [
  {
    id: "local-path",
    docsOnly: false,
    // `/home/<user>/` and `/Users/<User>/`, plus `~/.<tool>/` paths that carry
    // a further segment. Case-sensitive on the macOS form, because `lib/users/`
    // is an ordinary directory name and is not a home. A bare `~/.npmrc` is
    // portable and is left alone; `~/.sometool/projects/x/` is not.
    pattern:
      /(?:\/home\/[a-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|~\/\.[A-Za-z][A-Za-z0-9._-]*\/)/,
    stripUrls: true,
    allow: new RegExp(`${SHARED_HOMES.source}|${PORTABLE_DOTDIRS.source}`),
    message: "path into a specific machine or user account",
  },
  {
    id: "windows-machine-path",
    docsOnly: false,
    // THE SAME FAULT IN THE OTHER OPERATING SYSTEM'S SPELLING, which the unix
    // pattern above structurally cannot see: it looks for `/home/` and `/Users/`
    // with forward slashes and a Windows path has neither. Measured before this
    // rule existed: `C:\Users\someone\Downloads\file.xlsx` passed the gate
    // clean, and that exact shape was found committed in a sibling repository,
    // naming a person and a folder nobody else has.
    //
    // A drive letter plus a user directory names a machine exactly as
    // `/home/<user>/` does. `C:\Program Files\` does not and is left alone,
    // because that is a location every Windows machine shares.
    pattern: /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+/,
    stripUrls: true,
    message:
      "path into a specific machine's user directory, in the Windows spelling",
  },
  {
    id: "review-phase-heading",
    docsOnly: true,
    // ONLY the phase labels that mean nothing outside our own pipeline.
    // `## Design review` and `## Engineering review` stay legal on purpose: any
    // team writes those meaning the ordinary activity, and a rule that reported
    // them would be turned off inside a week.
    pattern: new RegExp(
      String.raw`^#{1,6}\s.*\b(?:${VOCABULARY.phases})[-\s]review\b`,
      "i",
    ),
    message: "a review-phase label from our pipeline in a heading",
  },
  {
    id: "autonomous-marker",
    docsOnly: true,
    // A marker an authoring tool writes to talk to itself. It says nothing about
    // this application and nobody reading this repository can act on it.
    pattern: /<!--\s*autonomous decision/i,
    message: "a marker written by an authoring tool to talk to itself",
  },
  {
    id: "pipeline-field",
    docsOnly: true,
    // THE BOLD MARKERS ARE THE TEMPLATE FIELD'S REAL SHAPE. Without them this
    // reads `- pipeline: build` in any embedded YAML snippet, and this repository
    // has several.
    pattern: /^\s*[-*]\s*\*\*(?:stage in )?pipeline:?\*\*\s*:?/i,
    message:
      "a template field describing how the document was produced, not what it decided",
  },
  {
    id: "pipeline-command",
    docsOnly: false,
    // A command from our authoring pipeline, named as a step of the method.
    //
    // THE BACKTICKS ARE THE WHOLE RULE, and without them it is a disaster here.
    // `/review` is also a REST path in this application: the post-visit review
    // route, its handler file and their tests all carry it legitimately. What
    // separates the two is that a path always has a segment before the slash, so
    // a backtick sitting immediately against it is the command sense and nothing
    // else. The sibling gate for pull request bodies keeps the LOOSE version of
    // this pattern on purpose, because on that surface there are no routes.
    pattern: new RegExp(
      `\`\\/(?:${VOCABULARY.commands}|${VOCABULARY.fileCommands})\``,
      "i",
    ),
    message:
      "a command from our authoring pipeline named as a step of the method",
  },
  {
    id: "our-tooling-name",
    docsOnly: false,
    // The name of OUR authoring stack, unconditionally. It is not installed here,
    // not run here, and not available to anybody who inherits this repository, so
    // every appearance describes how we work rather than how this application
    // does. There is no finding word to gate on either: naming the pipeline as
    // the method carries no verb at all.
    pattern: new RegExp(String.raw`\b(?:${VOCABULARY.stack})\b`, "i"),
    // Three files, and every one of them is the fix rather than the leak:
    //
    //   - `.gitignore` names the directory local tooling writes scratch state
    //     into. That line is LOAD BEARING: delete it and the scaffolding is
    //     committed on the next run, so a rule that flagged it would remove the
    //     guard and keep the problem.
    //   - `cliff.toml` carries the replacement that scrubs the word out of the
    //     generated changelog, so the word has to appear as the search pattern.
    //   - `changelog-gate.test.ts` is what proves that replacement works, and a
    //     fixture set is made of quotations of what is forbidden, exactly like
    //     this file's own test.
    exceptIn: [
      ".gitignore",
      "cliff.toml",
      "scripts/src/changelog-gate.test.ts",
    ],
    message:
      "the name of our authoring stack, which nobody inheriting this repository has",
  },
  {
    id: "reviewer-credit",
    docsOnly: false,
    // THE HIGHEST-VALUE RULE HERE AND THE ONE THAT HAD TO BE NARROWEST, because it
    // is the only one reading source at this volume. Measured when it was ported:
    // 88 lines were this shape, and 23 of the 43 affected files were production
    // source. Almost all of it was CODE COMMENTS rather than documents, which is
    // the surface nobody re-reads, so nothing else was ever going to catch them.
    //
    // THE LOOKAHEAD IS THE WHOLE DESIGN. One of the tool names is a real word,
    // this repository genuinely runs a review tool and names it in configuration,
    // and "design review" is something any team does. Matching those loosely
    // reports all of it. What is never ordinary prose is a credit standing ALONE
    // inside brackets, so the rule requires a real credit to be present AND the
    // whole parenthetical to be nothing but credits and connectives.
    //
    // A parenthetical that also carries a FACT is left alone deliberately:
    // `(measured 17s on a 100k-char token)` says what happened, and it stays.
    //
    // ONE LIMIT, STATED RATHER THAN PAPERED OVER: the scan is line by line, so a
    // credit the formatter wrapped across two lines escapes it. Sixteen of those
    // existed when this shipped and came out by hand. Making the scan multi-line
    // would mean re-deciding every other rule's line semantics.
    pattern: new RegExp(
      String.raw`(?<=^|[\s*/#-])\((?=[^()]*\b(?:${VOCABULARY.creditSubjects})\b)(?:\s*(?:${VOCABULARY.creditFillers})\s*[,;:+]?\s*)+\)(?=\s*(?:\*\/\}|\*\/|["']{3}|\}|$))`,
      "i",
    ),
    // AND THE LINE MUST NOT BE CODE. `const x = (review)` and `return (tool)` are
    // valid parenthesised expressions with all three properties above. Prettier
    // would normally strip those parens and none exist here today, but "unlikely"
    // is not the standard for a rule that blocks every open pull request when it
    // is wrong. Two branches, because a docstring body line carries no marker.
    context:
      /(?:^\s*(?:\*|\/\/|--|#)|\/\*|\*\/|["']{3})|^(?=[^=;{}]*$)(?!.*\b(?:return|const|let|var|await|yield|throw|new|typeof|case|if|while|for|switch|delete|void)\s*\()/,
    message:
      "credits who or what found this; state the finding, not the reviewer",
  },
  {
    id: "review-tool-attribution",
    docsOnly: false,
    // Crediting a review tool IN PROSE, which is the half the rule above cannot
    // see: that one requires the credit to stand alone inside brackets, so
    // `Raised by <tool> on this pull request` sails straight past it. Fifty-one of
    // these were here, and twenty-seven shared a line with the bracketed form.
    //
    // What is removed is only the attribution. `Raised in review on PR #45` keeps
    // the fact worth keeping, which is that the defect was caught before release
    // rather than in production; which tool noticed is our process, and it dates
    // the moment the tooling changes.
    //
    // THE NEGATIVE LOOKAHEAD IS WHAT KEEPS THIS OFF CONFIGURATION. A filename
    // ending in the tool's name is a reference to a committed file rather than a
    // credit, so the tool's own configuration file can be discussed anywhere in
    // the repository; and the file itself is exempt, because naming its own tool
    // is that file's job. Two changelog entries describe configuring it and take
    // a per-line ignore instead, because there the reason is a property of the
    // line.
    pattern: new RegExp(
      String.raw`\b(?:${VOCABULARY.bots})\b(?!\s*\.(?:ya?ml|json))`,
      "i",
    ),
    // Three files, and the last two are the interesting ones.
    //
    // The review tool's configuration file names its own tool, which is that
    // file's job.
    //
    // THE TWO RENDERER FILES CANNOT BE CLEANED AT ANY PRICE WORTH PAYING, and a
    // per-line ignore does not help either. `PDF_LAYOUT_VERSION` is a digest of
    // the renderer's own BYTES, comments included, and `pdf-layout-version.test.ts`
    // fails until the constant matches. So rewording an attribution in the
    // renderer closure forces that version to move, which marks every PDF already
    // on disk as built by an older renderer and makes each one rebuild on the
    // client's next download. Measured while trying: taking four words out moved
    // the digest to a24bbad74ecda48c, and adding the ignore comment instead moved
    // it somewhere else again, because the ignore is bytes too.
    //
    // So the exemption is a property of the file, which is exactly what this dial
    // is for. It is NOT the whole eight-file closure on purpose: anybody editing
    // one of those files for a real reason is already moving the digest and can
    // clean the attribution for free in the same change. Only these two carry one
    // today, and only a cleanup-only edit pays the rebuild for nothing.
    exceptIn: [
      VOCABULARY.botConfig,
      "artifacts/api-server/src/lib/pdf-generator.ts",
      "artifacts/api-server/src/lib/report-dates.ts",
    ],
    message:
      "credits a review tool with a finding; keep what was wrong and how it is fixed",
  },
  {
    id: "review-report-heading",
    docsOnly: true,
    pattern: /^#{1,6}\s.*\breview report\b/i,
    message: "authoring-tool report pasted into a document",
  },
  {
    id: "decision-audit",
    docsOnly: true,
    pattern: /\bdecision audit trail\b/i,
    message: "authoring-tool ledger; keep the decisions, drop the ledger",
  },
  {
    id: "restore-pointer",
    docsOnly: true,
    // The context gate matters: "restore point" is also what a DBA calls a PITR
    // target, and this product runs Postgres. The authoring-tool sense sits next
    // to a home-directory path or inside an HTML comment.
    //
    // `.md` was in this gate and is deliberately out. Cross-references to
    // Markdown files are everywhere in a Markdown repository, so it fired on
    // "pick a restore point, then follow docs/runbook.md", which is ordinary
    // database prose. That is the fail-closed direction, in a required job.
    pattern: /\brestore point\b/i,
    context: /(?:~\/|<!--)/,
    message: "pointer into an authoring tool's scratch state",
  },
  {
    id: "reviewer-voices",
    docsOnly: true,
    // "voice" is an ordinary word, so the context gate keeps this to review talk.
    pattern: new RegExp(
      String.raw`(?:\b(?:dual|both|eng|${VOCABULARY.phases}|design)[-\s]voices?\b|\b\d\/\d\s+voices\b)`,
      "i",
    ),
    context:
      /(?:\breview\b|\blens\b|\bconsensus\b|\bconfirmed\b|\bflagged\b|\bindependently\b|\bfound\b)/i,
    message: "reviewer tally; state the finding, not who agreed with it",
  },
  {
    id: "effort-estimate",
    docsOnly: true,
    // Digits only, so "three points" is untouched. A negative lookahead on a
    // following "of", so "3 points of contact" is too.
    //
    // The context gate applies to the DIGIT forms. Three of the alternatives
    // ("story points", "fibonacci", "t-shirt siz") appear in the gate as well
    // as the pattern, so they satisfy it themselves, which is intended: those
    // phrases mean one thing. It is the bare number next to "points" that needs
    // a second signal, because it is a font size or a chart far more often than
    // an estimate. Deliberately absent from the gate: "card", which is a UI
    // component in this codebase, and "confidence", which this repo uses for
    // contrast ratios.
    //
    // THE SELF-SATISFYING SET GREW, following the convention above rather than
    // replacing it. `8 SP`, `SP=3`, `5 pts` and `a 3-pointer` mean an effort
    // estimate and nothing else in any domain, so they belong in the gate as
    // well as the pattern for the same reason "story points" does. Before this
    // they were in the pattern only, so `adds 8 SP of work` passed whenever the
    // line carried no separate planning word, which is most of the time.
    // Measured over every tracked file, promoting them reports zero new lines,
    // so it cost no cleanup. `SP=3` and `3-pointer` are new to the pattern too.
    //
    // `re-point` deliberately stays OUT of the gate: it is ordinary English
    // ("re-point the client at the new folder") and also how a backlog item gets
    // re-estimated, so it needs the separate planning word to tell them apart.
    pattern:
      /(?:\bstory points?\b|\bfibonacci\b|\bt-shirt siz|\b\d+\s*(?:SP|pts)\b|\bSP\s?=\s?\d+|\b\d+-pointer\b|\b\d+[-\s]points?\b(?!\s+of\b)|\bre-point\b)/i,
    context:
      /(?:\bepic\b|\bsiz(?:e|ed|ing)\b|\bscored?\b|\bestimat|\bstory\b|\bfibonacci\b|\bt-shirt\b|\bvelocity\b|\bsprint\b|\bbacklog\b|\b\d+\s*(?:SP|pts)\b|\bSP\s?=\s?\d+|\b\d+-pointer\b)/i,
    message: "planning estimate; it belongs in the planning tool, not the repo",
  },
  {
    id: "effort-sizing",
    docsOnly: false,
    // THE OTHER SCALE. The rule above catches effort written as a number; this
    // catches it written as a size. They are separate because the shapes share
    // nothing: there is no digit to key on here, only a label sitting on a letter,
    // so the gate that makes the rule above safe has nothing to work with.
    //
    // THE BINDING IS THE WHOLE RULE. `best effort` is what this codebase calls
    // work it attempts and abandons after the commit, across the API server, the
    // frontend and their tests. A rule matching the bare word reports all of it
    // and is turned off the same week, so the label has to sit directly on a size.
    //
    // TWO SHAPES AND NOTHING WIDER: a labelled field (`- **Effort**: M`,
    // `Effort:  XL`) and a table column that declares itself in its header
    // (`| Effort |`), which is the only line a per-line scan can see a column
    // from. This repository was already clean of both when the rule landed; it
    // ships here so it stays that way, since the shape arrives with a document
    // written elsewhere rather than by drift.
    //
    // ONE LIMIT, STATED: the size letters are matched case-sensitively, so
    // `EFFORT: M` in a shouting heading escapes. Case-insensitive, the `S` arm
    // reads `Best effort: some platforms refuse to open a file`, which is a real
    // comment in this repository, and a rule that reports a comment about file
    // handling is a rule somebody deletes.
    pattern:
      /\|\s*[Ee]ffort\s*\||\b[Ee]ffort\*{0,2}\s*:\s*\*{0,2}\s*(?:XS|S|M|L|XL|XXL)(?:\s*[\u2013\u2014-]\s*(?:XS|S|M|L|XL|XXL))?\b/,
    message:
      "how big the work was expected to be, on a t-shirt scale; keep what made it large",
  },
  {
    id: "process-scale",
    docsOnly: false,
    // HOW MUCH MACHINERY WAS POINTED AT THE WORK. `reviewer-voices` catches a
    // tally of which reviewers agreed; this catches the count of how many ran at
    // all: `45 agents`, `3 independent skeptics`, `4 specialist reviews`. Nobody
    // inheriting this repository can act on any of it, and it dates the moment
    // the method changes.
    //
    // THE DIGIT AND THE PLURAL ARE THE NARROWING. A number bound to a plural
    // actor is a scale claim; the same words without both are ordinary prose.
    // `2 agent turns are persisted` and `4 specialist tools are configured` stay
    // legal, and a singular is admitted only when a review word settles the sense
    // (`4 specialist reviews`).
    //
    // DELIBERATELY ABSENT: `adversarial`. It reads as our method in "adversarial
    // review of an earlier draft flagged this" and as the software's own threat
    // model in "quadratic backtracking on adversarial strings", and this
    // repository carries both, in the same files. A rule cannot separate them,
    // so it would report legitimate lines and then be deleted. The attribution
    // sense is left to `reviewer-credit`, which requires the credit to stand
    // alone inside brackets.
    pattern:
      /\b\d+\s+(?:parallel\s+|independent\s+)?(?:(?:sub-?)?agents|skeptics|reviewers|critics|specialists|(?:agent|reviewer|specialist)\s+(?:reviews?|passes))\b/i,
    message:
      "a count of the reviewers or passes that were run; state what was found",
  },
];

/** Should this tracked path be read at all? Exported so the filter is testable. */
export function shouldScan(file: string): boolean {
  if (!file) return false;
  if (SKIP.has(file)) return false;
  if (BINARY.test(file)) return false;
  return true;
}

/**
 * Lines that sit inside a fenced code block, as a set of 1-based line numbers.
 *
 * Fenced blocks hold examples, pasted logs and sample commands. A path inside
 * one is illustrating a path rather than instructing the reader to open it, and
 * a link inside one is showing link syntax. Only the LINK rule honours this:
 * a machine path inside a fenced block is still a machine path a reader cannot
 * use, and this repo's own documentation puts real commands in fences.
 *
 * Two CommonMark details decide where a block ends, and getting either wrong
 * silently changes which lines are scanned:
 *
 *   A closing fence must be at least as long as the opening one, which is what
 *   lets a four-backtick fence contain a three-backtick example.
 *
 *   A closing fence may carry nothing but trailing whitespace. A same-length
 *   fence line with an info string (` ```js `) is CONTENT, not a close. Reading
 *   it as a close ends the block early and scans the rest of the example as
 *   real prose, which fails a pull request over a link that was never a link.
 */
export function fencedLines(lines: readonly string[]): ReadonlySet<number> {
  const inside = new Set<number>();
  let openWith: string | null = null;

  lines.forEach((line, i) => {
    const fence = line.match(FENCE);
    if (openWith === null) {
      if (fence) openWith = fence[1];
      return;
    }
    inside.add(i + 1);
    if (
      fence &&
      fence[1][0] === openWith[0] &&
      fence[1].length >= openWith.length &&
      fence[2].trim() === ""
    ) {
      openWith = null;
      inside.delete(i + 1);
    }
  });

  return inside;
}

/**
 * Link targets that are not repository paths and are nobody's business here:
 * an absolute URL, a protocol-relative URL, a scheme such as `mailto:`, a bare
 * fragment, and a root-absolute path (which is a served route, not a file).
 */
const NOT_A_REPO_PATH = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i;

/**
 * Inline `[text](target)` and image `![alt](target)`, plus `[label]: target`
 * definitions.
 *
 * Both spell the destination two ways, and the angle-bracket form is the one
 * that carries spaces: `[plan](<docs/site plan.md>)` is valid Markdown, and a
 * pattern that forbids whitespace in the destination does not merely mangle it,
 * it fails to match the link at all and lets a dead target through unchecked.
 * So each has two alternatives and two capture groups, bracketed first.
 *
 * The optional trailing group on the inline form is the link TITLE, which may
 * be quoted or parenthesised. It is matched so it cannot be mistaken for part
 * of the destination.
 */
const INLINE_LINK =
  /!?\[[^\]\n]{0,512}\]\(\s*(?:<([^<>\n]*)>|((?:[^()\s]|\([^()\s]*\)){1,512}))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g;
const REFERENCE_LINK =
  /^(?:\s{0,3}>\s?)*\s{0,3}\[[^\]\n]{1,512}\]:\s*(?:<([^<>\n]*)>|(\S+))/;

/**
 * Every relative link in a Markdown file that resolves to nothing tracked.
 *
 * `tracked` holds both files and every directory prefix of them, so a link to a
 * directory (`[the records](./docs/adr/)`) resolves as long as something lives
 * inside it. Anchors and query strings are stripped before resolving, and
 * percent-escapes are decoded, so `[a b](./a%20b.md)` finds `a b.md`.
 */
export function deadLinksIn(
  file: string,
  lines: readonly string[],
  tracked: ReadonlySet<string>,
): Violation[] {
  const fenced = fencedLines(lines);
  const dir = path.posix.dirname(file);
  const found: Violation[] = [];

  const check = (raw: string, lineNo: number, line: string): void => {
    if (NOT_A_REPO_PATH.test(raw)) return;

    // Nothing left after stripping the fragment and query means the link points
    // at the current document, not at a missing file. Two shapes reach here:
    // a bare `#anchor` (already excluded above, but cheap to be sure) and an
    // empty bracketed destination, `[x](<>)`.
    const bare = raw.split("#")[0].split("?")[0];
    if (!bare) return;

    let decoded: string;
    try {
      decoded = decodeURIComponent(bare);
    } catch {
      decoded = bare; // a stray `%` is not a link problem, leave the raw text
    }

    const target = path.posix
      .normalize(path.posix.join(dir, decoded))
      .replace(/\/$/, "");
    // A link that climbs out of the repository can never resolve to a tracked
    // path, and saying so is more useful than "not found".
    //
    // The test is the traversal SEGMENT, not the two characters. `..notes.md`
    // is an ordinary dot-prefixed filename that normalises to itself, and a
    // prefix test called it an escape attempt and refused a link to a tracked
    // file.
    if (target === ".." || target.startsWith("../")) {
      found.push({
        file,
        line: lineNo,
        rule: "dead-link",
        message: `link "${raw}" points outside the repository`,
        excerpt: line.trim(),
      });
      return;
    }
    if (tracked.has(target)) return;

    found.push({
      file,
      line: lineNo,
      rule: "dead-link",
      message: `link "${clamp(raw)}" resolves to "${clamp(target)}", which is not tracked in this repository`,
      excerpt: line.trim(),
    });
  };

  lines.forEach((line, i) => {
    const lineNo = i + 1;
    if (fenced.has(lineNo)) return;
    if (IGNORE.test(line)) return;
    // See MAX_LINK_SCAN_LINE. A line this long is not carrying a link anybody
    // reads, and running the link patterns over it is how a required check
    // turns into a hung job.
    if (line.length > MAX_LINK_SCAN_LINE) return;
    // Cheap structural gate before either pattern runs. Every link form has one
    // of these two, so a line without them cannot match and need not be walked.
    if (!line.includes("](") && !line.includes("]:")) return;

    // Match against the line with its inline code spans blanked out, so a
    // document that SHOWS link syntax is not read as containing links. The
    // original line is still what gets reported, so an excerpt stays legible.
    const subject = stripCodeSpans(line);

    // `m[1] ?? m[2]`: group 1 is the `<bracketed>` destination, group 2 the
    // bare one. Exactly one participates, and `??` rather than `||` so that an
    // EMPTY bracketed destination stays distinguishable from an absent group.
    // `check` then ignores it, which is correct rather than a gap: `[x](<>)` is
    // a link to the current document in CommonMark, so there is no target to
    // resolve and nothing to report.
    for (const m of subject.matchAll(INLINE_LINK)) {
      check(m[1] ?? m[2], lineNo, line);
    }
    const ref = subject.match(REFERENCE_LINK);
    if (ref) check(ref[1] ?? ref[2], lineNo, line);
  });

  return found;
}

/**
 * A rule's pattern with the global flag, because `matchAll` requires one and
 * every occurrence on a line has to be examined, not just the leftmost.
 *
 * The declared patterns stay NON-global, and that is asserted rather than
 * assumed: `RULES` is public, so a rule author reaching for `/g` would get a
 * regex whose `lastIndex` a future non-`matchAll` caller could carry between
 * lines. `matchAll` itself is safe here because it clones its argument rather
 * than advancing it, so the cached copies below never accumulate state. An
 * earlier version reset `lastIndex` on every call to guard against that, and
 * the reset was unreachable: deleting it changed no behaviour and no test could
 * tell. Dead defensive code is worse than none, because it says a hazard is
 * being handled.
 */
const GLOBAL_FORMS = new Map<RegExp, RegExp>();
function globalForm(rule: Rule): RegExp {
  let global = GLOBAL_FORMS.get(rule.pattern);
  if (!global) {
    global = new RegExp(rule.pattern.source, `${rule.pattern.flags}g`);
    GLOBAL_FORMS.set(rule.pattern, global);
  }
  return global;
}

/** Every violation in one file's text. Exported so a test can drive it directly. */
export function violationsIn(
  file: string,
  text: string,
  tracked?: ReadonlySet<string>,
): Violation[] {
  const isDoc = file.endsWith(".md");
  const lines = splitLines(text);
  const found: Violation[] = [];

  lines.forEach((line, i) => {
    if (IGNORE.test(line)) return;

    for (const rule of RULES) {
      if (rule.docsOnly && !isDoc) continue;
      if (rule.exceptIn?.includes(file)) continue;
      const subject = rule.stripUrls ? line.replace(URLS, " ") : line;

      // EVERY match on the line, not the first one. `String.match` without the
      // global flag returns only the leftmost hit, so a line reading
      // "copy from /home/runner/work/x to /home/alice/notes/y" had its rule
      // waived by the allowlisted CI path and the personal path after it was
      // never looked at. The allowlist is per occurrence, not per line.
      const hits = [...subject.matchAll(globalForm(rule))];
      if (hits.length === 0) continue;
      if (rule.allow && hits.every((hit) => rule.allow!.test(hit[0]))) continue;
      if (rule.context && !rule.context.test(subject)) continue;

      found.push({
        file,
        line: i + 1,
        rule: rule.id,
        message: rule.message,
        // The URL-stripped subject, not the raw line. `local-path` blanks URLs
        // before matching and is the one rule that runs over every tracked text
        // file, so reprinting the raw line put a full credentialed connection
        // string into a CI log over a match that had nothing to do with it.
        // Print what the matcher actually saw.
        excerpt: subject.trim(),
      });
    }
  });

  // `tracked` is optional and an ABSENT set means "do not check links", never
  // "nothing is tracked". With an empty-set default, any caller who omitted it
  // got a dead-link violation for every relative link in the file, which is the
  // fail-closed shape this gate is built to avoid, handed out by an API default.
  if (isDoc && tracked) found.push(...deadLinksIn(file, lines, tracked));
  return found;
}

/**
 * Every path prefix of every tracked file, so a link to a directory resolves.
 * `docs/adr/0001-x.md` contributes `docs`, `docs/adr` and the file itself.
 *
 * `.` is seeded because a link to the repository root (`[home](./)`) normalises
 * to it, and the root exists by construction. Without it the one directory that
 * definitely resolves is the one reported dead.
 */
export function trackedPaths(files: readonly string[]): ReadonlySet<string> {
  const all = new Set<string>(["."]);
  for (const file of files) {
    all.add(file);
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i += 1)
      all.add(parts.slice(0, i).join("/"));
  }
  return all;
}

export interface ScanResult {
  violations: Violation[];
  /** How many files were READ. The only evidence a reader has that work happened. */
  scanned: number;
  /** WHICH files were read, so a test can assert coverage of a class of file. */
  readPaths: string[];
  /**
   * Files that were listed, selected for scanning, and then vanished between the
   * listing and the read. Legitimate mid-rebase; never legitimate in CI, where
   * the tree is a fresh checkout. Counted so it cannot be silent.
   */
  missing: string[];
}

/**
 * Scan a list of tracked paths. `read` is injected so a test can drive the
 * selection, the unreadable-file path and the binary guard without a
 * filesystem.
 *
 * Byte order, not locale order. `localeCompare` reads collation from the
 * ambient locale, so the same violation set printed in a different order on a
 * developer machine than on the runner. The report IS the artifact of this
 * check, so diffing two runs has to be a reliable move.
 */
export function scan(
  files: readonly string[],
  read: (file: string) => string,
): ScanResult {
  const tracked = trackedPaths(files);
  const violations: Violation[] = [];
  const readPaths: string[] = [];
  const missing: string[] = [];
  /** Ceilinged files this run actually read, so an unmeasured one can be reported. */
  const measured = new Set<string>();

  for (const file of files) {
    if (!shouldScan(file)) continue;

    let text: string;
    try {
      text = read(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // A file in the index but not on disk is a staged deletion mid-refactor,
      // not a hole in the scan. It is still COUNTED, because the same code hides
      // a real hole: a filename this process could not name correctly resolves
      // to a path that does not exist, and it went missing without a trace.
      if (code === "ENOENT") {
        missing.push(file);
        continue;
      }
      violations.push({
        file,
        line: 0,
        rule: "unreadable",
        message: `could not be read (${code ?? "unknown"}), so it was not checked`,
        excerpt: "",
      });
      continue;
    }
    if (text.includes("\0")) continue; // binary that slipped past the extension list

    readPaths.push(file);

    // A CEILING IS REPORTED THROUGH THE SAME LIST AS EVERY OTHER FINDING, and
    // deliberately not one of its own. A separate list needs its own term in the exit
    // condition, and a sibling repository measured a mutation that deleted that term:
    // it printed the finding and then reported the run clean. One list means there is
    // no term to forget.
    const ceiling = SIZE_CEILINGS.get(file);
    if (ceiling) {
      measured.add(file);
      if (text.length > ceiling.maxChars) {
        const over = Math.round(
          ((text.length - ceiling.maxChars) / ceiling.maxChars) * 100,
        );
        violations.push({
          file,
          line: 1,
          rule: "size-ceiling",
          message: ceiling.remedy,
          excerpt:
            `${text.length.toLocaleString("en-US")} chars against a ceiling of ` +
            `${ceiling.maxChars.toLocaleString("en-US")} (${over}% over)`,
        });
      }
    }

    violations.push(...violationsIn(file, text, tracked));
  }

  // AND IT FAILS IF IT NEVER LOOKED. A file with a ceiling that the scan did not read
  // is the case the ceiling exists for: the likeliest reason a tracked file is skipped
  // is that it grew past the byte cap. Reporting clean there would be the gate deleting
  // its own most useful finding.
  for (const file of SIZE_CEILINGS.keys()) {
    if (tracked.has(file) && !measured.has(file)) {
      violations.push({
        file,
        line: 0,
        rule: "size-ceiling-unmeasured",
        message:
          "has a size ceiling but this scan never read it, so the ceiling was not " +
          "applied. It is tracked, so it was skipped: most likely it grew past the " +
          "byte cap, which is the very case the ceiling exists for.",
        excerpt: "",
      });
    }
  }

  violations.sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line,
  );
  return { violations, scanned: readPaths.length, readPaths, missing };
}

/**
 * Where a report goes. Injected so a test can assert what was printed, which
 * neither sibling gate can do: both call `console` directly, so their output is
 * only reachable by spawning them. Keep the seam.
 */
export interface ReportOutput {
  log(message: string): void;
  error(message: string): void;
}

/** Turn a scan result into output plus an exit code. Exported so a test can assert both. */
export function report(
  result: ScanResult,
  out: ReportOutput = console,
): number {
  const { violations, scanned, missing } = result;

  const printAll = (): void => {
    for (const v of violations) {
      out.error(`  ${v.file}:${v.line}  [${v.rule}] ${clamp(v.message, 300)}`);
      if (v.excerpt) out.error(`    ${clamp(v.excerpt)}\n`);
    }
  };

  // Loud, always, whatever else happened. A listed file that was never opened is
  // coverage this run did not have, and the whole design rests on the printed
  // count meaning something.
  if (missing.length > 0) {
    out.error(
      `check-docs-hygiene: ${missing.length} listed file(s) could not be opened and were NOT checked.\n` +
        "  Expected mid-rebase, never in CI. If this appears on a clean checkout, the\n" +
        "  listing and the filesystem disagree about a name and that file is unscanned.",
    );
    for (const file of missing) out.error(`    ${file}`);
  }

  if (scanned === 0) {
    // Exit 2, not 1 and not 0. "Nothing was checked" is a different outcome
    // from "checked and found problems", and it must never be readable as
    // "checked and found none".
    out.error(
      "check-docs-hygiene: scanned 0 files.\n" +
        "  NOTHING was checked. This is not a pass.",
    );
    printAll();
    return 2;
  }

  if (violations.length === 0) {
    out.log(
      `check-docs-hygiene: clean (${scanned} files read).\n` +
        "  This checked FILES only. The commit messages, the pull request body and\n" +
        "  the branch name are read by check-pr-hygiene, which runs beside this one.",
    );
    return 0;
  }

  out.error(
    `check-docs-hygiene: ${violations.length} violation(s) across ${scanned} files read.\n`,
  );
  printAll();
  out.error(
    "Keep the reasoning, drop the scaffolding. If a line is genuinely fine,",
  );
  out.error(
    "mark it with an HTML comment: docs-hygiene-ignore, a colon, and the reason.",
  );
  return 1;
}

/**
 * Tracked paths, root-relative, regardless of the working directory.
 *
 * `git ls-files` is relative to the working directory, so without pinning the
 * repository root, running this from a subdirectory scans that subtree and
 * reports a full-run pass. `--full-name -- :/` gives root-relative paths for
 * the whole repository either way.
 */
export function listTracked(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z", "--full-name", "--", ":/"], {
    encoding: "utf8",
    cwd: root,
    // stderr is CAPTURED, not inherited. git's own failure messages carry an
    // absolute path ("detected dubious ownership in repository at ..."), and
    // inheriting the stream would print one straight past the catch block that
    // exists to keep filesystem paths out of a shared log. That is this
    // program's whole subject, so it does not get to make the mistake itself.
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
}

function main(): void {
  // DOCS_HYGIENE_ROOT exists so the tests can spawn this script exactly as CI
  // spawns it, against a throwaway fixture, and assert the EXIT CODE. Nothing
  // in production sets it. Same seam, and the same reason, as
  // RENDER_CONFIG_ROOT on check-render-config.ts: without it the exit codes are
  // unreachable by any test, and the exit code is the only thing CI reads.
  const root =
    process.env.DOCS_HYGIENE_ROOT ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  let files: string[];
  try {
    files = listTracked(root);
  } catch {
    // The error object is not printed: it carries a filesystem path, and this
    // program's whole subject is that filesystem paths do not belong in output
    // other people read.
    console.error(
      "check-docs-hygiene: could not list tracked files.\n" +
        "  NOTHING was checked. This is not a pass.",
    );
    process.exit(2);
  }

  const rootReal = realpathSync(root);

  const read = (file: string): string => {
    const abs = path.join(root, file);
    // A tracked symlink is NOT read, and it is not a violation either. Reading
    // one scans something that is not this repository and echoes its contents
    // into a CI log; calling it a violation would permanently fail this
    // required check for any repository that legitimately tracks one.
    // ENOENT is the "listed but not opened" channel, so it shows up in the
    // missing count rather than vanishing.
    if (lstatSync(abs).isSymbolicLink()) {
      throw Object.assign(new Error("symlink"), { code: "ENOENT" });
    }
    // The lstat above only inspects the FINAL component, so a path reached
    // THROUGH a symlinked directory walks straight past it. `git add` refuses
    // that shape ("beyond a symbolic link") but `git update-index --cacheinfo`
    // writes it into the index without complaint, so it is reachable rather
    // than theoretical, and the file it would read is not this repository.
    if (!realpathSync(abs).startsWith(`${rootReal}${path.sep}`)) {
      throw Object.assign(new Error("outside the repository"), {
        code: "EOUTSIDE",
      });
    }
    return readFileSync(abs, "utf8");
  };

  const code = report(scan(files, read));
  if (code !== 0) process.exit(code);
}

// Only run when invoked directly, so the test file can import the checks. The
// comparison is subtle enough to have been wrong in three files at once; the
// reasoning, and the measurement, live in is-main-module.ts.
if (isMainModule(import.meta.url)) main();
