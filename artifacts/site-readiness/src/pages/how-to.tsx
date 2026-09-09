import { ReactNode, useEffect } from "react";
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
  // A FORWARDED LINK HAS TO LAND WHERE IT POINTS, and the browser cannot do it
  // for us: the page renders behind the auth gate, so by the time a section
  // exists the browser has already tried the anchor and failed.
  //
  // The hash is matched against the nine ids rather than handed to
  // `querySelector`, because it arrives from a URL somebody else wrote.
  // `decodeURIComponent` throws on a malformed escape, so it is guarded rather
  // than trusted.
  useEffect(() => {
    let wanted = window.location.hash.slice(1);
    try {
      wanted = decodeURIComponent(wanted);
    } catch {
      return;
    }
    if (!SECTIONS.some((section) => section.id === wanted)) return;
    document.getElementById(wanted)?.scrollIntoView();
  }, []);

  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-8 max-w-3xl space-y-10">
        <div className="border-l-4 border-primary pl-4">
          <h1 className="text-3xl font-bold tracking-tight uppercase text-balance">
            How To
          </h1>
          {/*
            The dashboard now leads with this same sentence, in the same slot,
            and `how-to.test.tsx` pins the two equal. The classes match for the
            same reason the words do: the same instruction painted two ways on
            two screens is a softer version of the drift that assertion exists
            to stop. Changing one without the other is what to avoid.
          */}
          <p className="mt-2 text-base font-semibold text-foreground text-balance">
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
    // `scroll-mt-28`: the header is sticky and 64px tall, and 105px while a
    // failed sign out is reported, measured in a browser rather than added up
    // from the notice's font size, which is how an earlier 96px got here and
    // left 8 of the 9 jumps under the header in that state.
    //
    // `tabIndex={-1}` makes the jump land focus on the section in every
    // browser rather than leaving it browser-dependent. The ring is the
    // `focus-visible` spelling, never `focus`, so a tap draws nothing while
    // Enter on a jump link still shows a keyboard user where they landed;
    // `focus:outline-none` took that away from them.
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      tabIndex={-1}
      className="scroll-mt-28 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <div className="mb-4 border-b-2 border-primary pb-2">
        <h2
          id={`${id}-heading`}
          className="text-xl font-bold tracking-tight uppercase text-balance"
        >
          {title}
        </h2>
      </div>
      {/* `text-base`, not the `text-sm` every other panel uses: this is the
          only page in the product meant to be READ rather than scanned, seven
          hundred words of it, outdoors on a jobsite. */}
      <ul className="space-y-3 text-base leading-relaxed list-disc pl-5 marker:text-muted-foreground">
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
          If your session ends while you are working, sign in again in the same
          tab. Nothing you saved is lost, and you are returned to the report you
          were on.
        </li>
        <li>
          Signing out is the last control in the top bar. On a phone it is the
          door icon with no words beside it, and it reads as <Ui>Sign Out</Ui>{" "}
          to a screen reader. Use it on a shared phone.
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
          that name already exists the app warns you and still lets you add it,
          so read the warning before you do.
        </li>
        <li>
          Tap <Ui>Generate Report</Ui>. The app now shows how far along the
          upload is. You can move around the app while it uploads. Do not close
          the tab or pull down to refresh: that stops the upload, and a stopped
          upload has to be sent again from the beginning.
        </li>
        <li>
          <Ui>Stop upload</Ui> stops it. Your video stays attached, so you can
          send it again from somewhere with better signal.
        </li>
        <li>
          If it fails, the app says so on the screen and stays there, and your
          video stays attached. When it says the whole video was sent but it did
          not hear back, look under <Ui>Uploads</Ui> before sending again, or
          the contractor gets two reports. If you were on another screen when it
          finished, the dashboard tells you when you come back.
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
          <Ui>Report ready</Ui> appears if this page is still open when it
          finishes. Either way the report is at the top of{" "}
          <Ui>Recent Inspections</Ui> next time you look.
        </li>
        <li>
          A failure shows as <Ui>Report failed</Ui> and leaves a row under{" "}
          <Ui>Uploads</Ui>. Tap the retry arrow on that row to try again with
          the same video. The arrow is not there when a retry cannot work: if
          the video is no longer stored the row says{" "}
          <Ui>Upload the walkthrough again to try.</Ui>, and if it could not be
          read as a video the row says to upload a new recording, which means
          filming the walkthrough again.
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
          <Ui>Inspection Log & Findings</Ui> lists every item, most with a
          picture from the moment you called it out. One with none says{" "}
          <Ui>No Image Available</Ui>. Narrow it with <Ui>All</Ui>,{" "}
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
          Something the report missed? Tap <Ui>Add finding</Ui>. The form takes
          a <Ui>Photo (optional)</Ui> first, then <Ui>Title</Ui>,{" "}
          <Ui>Location</Ui>, <Ui>Status</Ui>, <Ui>Trade (optional)</Ui> and{" "}
          <Ui>Deficiency</Ui>. Add the photo from the camera roll, and tap{" "}
          <Ui>Add finding</Ui> again to save it.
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
          The <Ui>Delivery to Dropbox</Ui> panel says where it stands. It is
          below <Ui>Action Items for General Contractor</Ui>, above the
          findings. <Ui>Queued</Ui>, <Ui>Delivered</Ui> and{" "}
          <Ui>Trying again</Ui> all mean it is on its way.
        </li>
        <li>
          Four states mean it is not. <Ui>Not delivered</Ui> is the one you can
          act on: tap <Ui>Send again</Ui>. That button is on the panel in every
          state, and in the other six it is greyed out with the reason
          underneath, so read the reason before you press it.{" "}
          <Ui>Keeps failing</Ui> is for your administrator. <Ui>Not sent</Ui>{" "}
          means the report is older than the delivery cutoff, and editing it
          puts it back in the queue. <Ui>Not sending</Ui> means automatic
          delivery is switched off.
        </li>
        <li>
          <Ui>Open the jobsite folder</Ui> opens the Dropbox folder itself.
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
          jobsite everywhere in the app. A folder already created in Dropbox
          keeps the old name, and the document inside it picks up the new one on
          the next delivery.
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
          nothing filed under it. One with reports refuses and the row says so;{" "}
          <Ui>Show These Reports</Ui> finds what is filed under it.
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
          Only the upload needs the tab open, and you can move around the app
          while it runs. Anything after <Ui>Upload received</Ui> happens on the
          server, so you can close the tab.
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
