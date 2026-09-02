import { ReactNode } from "react";
import { Link } from "wouter";
import { ArrowLeft } from "lucide-react";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";

/**
 * The one page a project manager reads before their first walkthrough, and the
 * page they come back to on the jobsite when a button does not do what they
 * expected. It is reached from the top bar on every signed-in screen.
 *
 * EVERY ON-SCREEN NAME IS WRAPPED IN `<Ui>`, and that is a contract rather than
 * styling. `how-to.test.tsx` reads this file, extracts every `<Ui>` label, and
 * fails if the label no longer appears verbatim in the rest of `src/`. A how-to
 * that says "tap Upload" when the button says "Generate Report" is worse than
 * none, because the reader concludes the app is broken rather than the guide.
 * So: put a name in `<Ui>` only when it is the exact text the screen shows, and
 * keep plain prose plain. A label the app renders from a template (`Save
 * summary` from `Save ${label}`) is listed in that test by hand.
 *
 * The order of the sections is the order the work happens in, filming to the
 * contractor's Dropbox, because the question a PM has is "what do I do next",
 * not "what does this button mean".
 *
 * Words only, no screenshots: an image of a screen goes stale the day the
 * screen changes and says nothing about why, and it costs bytes on a jobsite
 * link.
 */
export function HowTo() {
  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-8 max-w-3xl space-y-10">
        <div className="border-l-4 border-primary pl-4">
          <h1 className="text-3xl font-bold tracking-tight uppercase text-balance">
            How To
          </h1>
          <p className="text-muted-foreground font-mono mt-2 uppercase text-sm">
            Talk while you film. The report is built from what you say.
          </p>
        </div>

        <nav aria-label="Sections">
          <ol
            role="list"
            className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 text-sm font-mono"
          >
            {SECTIONS.map((section, index) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className="flex min-h-11 items-center gap-2 uppercase hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                >
                  <span className="text-muted-foreground" aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  {section.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        {SECTIONS.map((section) => (
          <Section key={section.id} id={section.id} title={section.title}>
            {section.body}
          </Section>
        ))}

        <div className="border-t border-border pt-6 space-y-6">
          <p className="text-sm text-muted-foreground">
            Anything this page does not answer goes to your administrator, with
            the report ID from the top of the report.
          </p>
          <Button
            asChild
            variant="outline"
            className="w-full font-mono text-xs uppercase rounded-none border-2 touch-manipulation"
          >
            <Link href="/">
              <ArrowLeft className="w-3 h-3 mr-1" aria-hidden="true" /> Back to
              Dashboard
            </Link>
          </Button>
        </div>
      </div>
    </Layout>
  );
}

/** A name exactly as the screen shows it. See the docblock above. */
function Ui({ children }: { children: string }) {
  return <b className="font-semibold text-foreground">{children}</b>;
}

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    // `scroll-mt-24`: the header is sticky, 64px tall and 88px while a failed
    // sign out is reported, so an anchor jump without it lands the heading
    // under the header. `tabIndex={-1}` makes the jump land focus on the
    // section in every browser rather than leaving it browser-dependent; the
    // outline is off because a programmatic focus after a tap is not
    // focus-visible and the ring would read as a stray border.
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      tabIndex={-1}
      className="scroll-mt-24 focus:outline-none"
    >
      <div className="mb-4 border-b-2 border-primary pb-2">
        <h2
          id={`${id}-heading`}
          className="text-xl font-bold tracking-tight uppercase text-balance"
        >
          {title}
        </h2>
      </div>
      <ul className="space-y-3 text-sm leading-relaxed list-disc pl-5 marker:text-muted-foreground">
        {children}
      </ul>
    </section>
  );
}

const SECTIONS: { id: string; title: string; body: ReactNode }[] = [
  {
    id: "film",
    title: "Film and narrate",
    body: (
      <>
        <li>
          Talk while you film. The report is built from what you say, confirmed
          by what the camera sees. Point at each item and say what has to happen
          before the equipment can go in, the way you would tell the contractor:
          &ldquo;sheetrock here, needs tape and float&rdquo;, &ldquo;electrical
          not tied in&rdquo;, &ldquo;parking lot not finished&rdquo;.
        </li>
        <li>
          Say a measurement out loud if it matters. The report quotes it as you
          said it and never guesses one.
        </li>
        <li>
          Work that is under way, a part that has not arrived, something another
          trade is waiting on: all of those are findings if you say them.
        </li>
        <li>
          Skip the small talk. A meeting being arranged or a call you mean to
          make does not become a finding.
        </li>
        <li>
          One video per site visit, as the phone saved it. The dashboard says
          what it takes: <Ui>MP4, MOV up to 500MB</Ui>. If it cannot take a
          file, it says so.
        </li>
      </>
    ),
  },
  {
    id: "sign-in",
    title: "Sign in",
    body: (
      <>
        <li>
          Open the app on the phone you film with. Enter your <Ui>Email</Ui> and{" "}
          <Ui>Password</Ui> and tap <Ui>Sign In</Ui>. Passwords come from your
          administrator.
        </li>
        <li>
          If your session ends, sign in again. Nothing you saved is lost, and
          you are returned to the report you were on.
        </li>
        <li>
          <Ui>Sign Out</Ui> is in the top bar. Use it on a shared phone.
        </li>
      </>
    ),
  },
  {
    id: "upload",
    title: "Upload",
    body: (
      <>
        <li>
          On the dashboard, tap <Ui>Choose or drag a video here</Ui> and pick
          the walkthrough from your camera roll.
        </li>
        <li>
          Under <Ui>Project</Ui>, tap <Ui>Select a project</Ui> and pick the
          jobsite, or tap <Ui>New Project</Ui> to add one. If a jobsite with
          that name already exists the app says so, so you do not make a second
          one.
        </li>
        <li>
          Tap <Ui>Generate Report</Ui>. Keep the page open while the app says it
          is uploading the video. A lost signal here means uploading again.
        </li>
        <li>
          <Ui>Upload Failed</Ui> means the video never reached the server. Find
          signal and tap <Ui>Generate Report</Ui> again.
        </li>
        <li>
          When you see <Ui>Upload received</Ui>, you can put the phone away.
          Everything after that happens on the server.
        </li>
      </>
    ),
  },
  {
    id: "wait",
    title: "Wait",
    body: (
      <>
        <li>
          The <Ui>Uploads</Ui> panel on the dashboard shows the stages:{" "}
          <Ui>Analyzing the walkthrough</Ui>, <Ui>Capturing screenshots</Ui>,{" "}
          <Ui>Building the PDF</Ui>. This takes a few minutes, longer for a long
          walkthrough.
        </li>
        <li>
          <Ui>Report ready</Ui> appears when it is done, and the report is at
          the top of <Ui>Recent Inspections</Ui>.
        </li>
        <li>
          If it says <Ui>Report failed</Ui>, tap the retry arrow beside it to
          try again with the same video. If the video is no longer stored,
          upload the walkthrough again.
        </li>
      </>
    ),
  },
  {
    id: "read",
    title: "Read the report",
    body: (
      <>
        <li>
          Tap a report under <Ui>Recent Inspections</Ui>. <Ui>Search</Ui> and
          the <Ui>Project</Ui>, <Ui>Owner</Ui> and <Ui>Sort</Ui> controls narrow
          the list.
        </li>
        <li>
          The top of the report shows the jobsite and its status,{" "}
          <Ui>NOT READY</Ui>, <Ui>PARTIALLY READY</Ui> or <Ui>COMPLETE</Ui>,
          then the <Ui>Executive Summary</Ui> and the{" "}
          <Ui>Action Items for General Contractor</Ui>.
        </li>
        <li>
          <Ui>Inspection Log & Findings</Ui> lists every item with a picture
          from the moment you called it out. Narrow it with <Ui>All</Ui>,{" "}
          <Ui>Not Ready</Ui>, <Ui>Partially Ready</Ui> and <Ui>Complete</Ui>.
        </li>
        <li>
          <Ui>Download PDF</Ui> gives you the report as the contractor receives
          it, rebuilt with your latest edits.
        </li>
      </>
    ),
  },
  {
    id: "fix",
    title: "Fix the report",
    body: (
      <>
        <li>
          Anything with an <Ui>Edit</Ui> button can be changed: the summary, the
          action items, the overall status and date, and each finding. Tap{" "}
          <Ui>Save summary</Ui>, <Ui>Save action items</Ui>,{" "}
          <Ui>Save details</Ui> or <Ui>Save finding</Ui> when you are done, or{" "}
          <Ui>Cancel</Ui>.
        </li>
        <li>
          <Ui>Unsaved changes</Ui> means an edit is waiting on this phone. It
          survives a lost signal. Finish it or discard it.
        </li>
        <li>
          Wrong picture on a finding? Tap the button under it that offers the
          other frames, pick one, tap <Ui>Use this frame</Ui> and then{" "}
          <Ui>Tap again to replace the picture</Ui>.{" "}
          <Ui>Put the original picture back</Ui> undoes it. A sideways picture
          turns with <Ui>Turn right</Ui> and <Ui>Save this way up</Ui>.
        </li>
        <li>
          Something the report missed? Tap <Ui>Add finding</Ui>, fill in{" "}
          <Ui>Title</Ui>, <Ui>Location</Ui>, <Ui>Trade</Ui>, <Ui>Status</Ui> and{" "}
          <Ui>Deficiency</Ui>, add a <Ui>Photo (optional)</Ui> from the camera
          roll, and tap <Ui>Add finding</Ui> again to save it.
        </li>
        <li>
          Not a finding? Tap <Ui>Delete</Ui> on it and confirm.
        </li>
        <li>
          Every saved edit goes into the PDF and into the next delivery to
          Dropbox.
        </li>
      </>
    ),
  },
  {
    id: "dropbox",
    title: "Delivery to Dropbox",
    body: (
      <>
        <li>
          Nothing to press. A few minutes after your last edit, the PDF goes to
          the jobsite&rsquo;s folder in Dropbox, where the contractor picks it
          up. Make your corrections first, or the contractor gets the first
          version and then a corrected one.
        </li>
        <li>
          The <Ui>Delivery to Dropbox</Ui> panel at the bottom of the report
          says where it stands: <Ui>Queued</Ui>, <Ui>Delivered</Ui>,{" "}
          <Ui>Trying again</Ui>, <Ui>Keeps failing</Ui> or{" "}
          <Ui>Not delivered</Ui>. The last two are for your administrator.{" "}
          <Ui>Not sending</Ui> means delivery is switched off for this site.
        </li>
        <li>
          <Ui>Open the jobsite folder</Ui> opens the Dropbox folder.{" "}
          <Ui>Send again</Ui> queues the current version once more.
        </li>
      </>
    ),
  },
  {
    id: "filing",
    title: "Rename, move, delete",
    body: (
      <>
        <li>
          <Ui>Rename</Ui>, next to the project name on a report, renames the
          jobsite everywhere. Dropbox keeps the copy it already has under the
          old name.
        </li>
        <li>
          Filed under the wrong jobsite? Tap <Ui>Move to another jobsite</Ui>,
          pick the jobsite, then <Ui>Review move</Ui> and <Ui>Move report</Ui>.
          A copy already in Dropbox stays in the old folder; the app cannot
          remove it.
        </li>
        <li>
          <Ui>Delete report</Ui> removes the report, its PDF and its pictures
          from the app. It does not reach into Dropbox.
        </li>
        <li>
          <Ui>Manage Projects</Ui>, on the dashboard, removes a jobsite that has
          nothing filed under it.
        </li>
      </>
    ),
  },
  {
    id: "trouble",
    title: "When something goes wrong",
    body: (
      <>
        <li>
          Lost signal: the app says so, and nothing you saved is lost. Move to
          better signal and tap the same button again.
        </li>
        <li>
          Only the upload needs the page open. Anything after{" "}
          <Ui>Upload received</Ui> happens on the server, so you can leave.
        </li>
        <li>
          A message about the Dropbox connection, or a report that stays{" "}
          <Ui>Not delivered</Ui>, is for your administrator. Send them the
          report ID from the top of the report.
        </li>
      </>
    ),
  },
];
