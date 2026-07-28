import { useState, useRef, useCallback } from "react";
import { Link } from "wouter";
import { Layout } from "@/components/layout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from "@/components/ui/card";
import { ProjectPicker, type ProjectSelection } from "@/components/project-picker";
import { UploadCloud, FileVideo, Loader2, ArrowRight, Video, X, Activity, User } from "lucide-react";
import { useListReports, useGenerateReport, getListReportsQueryKey, getListProjectsQueryKey, getListReportJobsQueryKey } from "@workspace/api-client-react";
import { JobStatusPanel } from "@/components/job-status-panel";
import { format } from "date-fns";
import { StatusBadge } from "@/components/status-badge";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";

export function Home() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  
  const [file, setFile] = useState<File | null>(null);
  const [project, setProject] = useState<ProjectSelection | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const { data: reports = [], isLoading: isLoadingReports } = useListReports();
  const generateMutation = useGenerateReport();

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const droppedFile = e.dataTransfer.files[0];
      if (droppedFile.type.startsWith('video/')) {
        setFile(droppedFile);
      } else {
        toast({
          title: "Invalid file type",
          description: "Please upload a video file (.mp4, .mov, etc.)",
          variant: "destructive"
        });
      }
    }
  }, [toast]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      setFile(e.target.files[0]);
    }
  };

  // Clearing the React state is not enough: the <input type="file"> keeps its
  // own value, and picking the SAME file again then fires no change event at
  // all, so the PM taps the picker, chooses their video and nothing happens.
  // This used to be reachable only by tapping the clear button; queueing now
  // clears the form on every successful upload, which puts it on the main path
  // (re-uploading the same walkthrough after picking the wrong project).
  const clearSelectedFile = () => {
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // The single reason the generate button is disabled, or null when it is
  // enabled. Rendered next to the button rather than left implicit: a greyed-out
  // button with no explanation is the most common way a PM gets stuck on a
  // jobsite with no idea what the app wants from them.
  const blockedReason = !file
    ? "Add a video to continue."
    : !project
      ? "Pick a project, or create one, to continue."
      : null;

  const handleGenerate = () => {
    if (!file || !project) return;

    generateMutation.mutate({
      data: {
        video: file,
        // Exactly one of the two, matching the API contract. Sending both, or
        // neither, is a 400.
        ...(project.kind === "existing"
          ? { project_id: project.id }
          : { new_project_name: project.name }),
      }
    }, {
      onSuccess: () => {
        // The upload is stored and queued; the report does not exist yet. Say
        // that, rather than "analysis complete", and say the part that is the
        // whole point of this change: they can leave.
        toast({
          title: "Upload received",
          description:
            "Building the report now. You can close this page and come back to it.",
        });
        // Clear the form so the same video cannot be queued twice by a second
        // tap on a button that is no longer busy.
        clearSelectedFile();
        setProject(null);
        // Wake the panel immediately instead of waiting for its next poll: it
        // only polls while something is active, and this is what makes
        // something active.
        queryClient.invalidateQueries({ queryKey: getListReportJobsQueryKey() });
        // Deliberately no navigation. The PM may already have scrolled away or
        // walked off, and there is no report to navigate to yet. The panel below
        // tracks it and the report lands at the top of the list when it is done.
      },
      onError: (error) => {
        toast({
          title: "Upload Failed",
          description: error.data?.error || "The upload could not be queued.",
          variant: "destructive"
        });
      }
    });
  };

  return (
    <Layout>
      <div className="container mx-auto px-4 md:px-8 py-8 max-w-5xl space-y-12">
        
        {/* Upload Section */}
        <section>
          <div className="mb-6 border-l-4 border-primary pl-4">
            <h1 className="text-3xl font-bold tracking-tight uppercase">New Site Inspection</h1>
            <p className="text-muted-foreground font-mono mt-2 uppercase text-sm">Upload video walkthrough for automated readiness analysis</p>
          </div>
          
          <Card className="border-2 shadow-none border-primary/20">
            <CardContent className="p-6 md:p-8">
              <div className="grid md:grid-cols-2 gap-8">
                
                {/* Left: Dropzone */}
                <div 
                  className={`border-2 border-dashed flex flex-col items-center justify-center p-8 text-center transition-colors min-h-[300px] ${
                    isDragging ? 'border-primary bg-primary/5' : 
                    file ? 'border-primary bg-secondary/30' : 'border-border bg-card hover:bg-secondary/50'
                  }`}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={() => !file && fileInputRef.current?.click()}
                >
                  <input 
                    type="file" 
                    ref={fileInputRef} 
                    onChange={handleFileSelect} 
                    accept="video/*" 
                    className="hidden" 
                  />
                  
                  {file ? (
                    <div className="flex flex-col items-center space-y-4 w-full">
                      <div className="w-16 h-16 bg-primary text-primary-foreground flex items-center justify-center">
                        <Video className="w-8 h-8" />
                      </div>
                      <div className="space-y-1 w-full px-4">
                        <p className="font-bold truncate text-sm" title={file.name}>{file.name}</p>
                        <p className="text-xs font-mono text-muted-foreground">{(file.size / (1024 * 1024)).toFixed(2)} MB</p>
                      </div>
                      <Button 
                        variant="outline" 
                        size="sm" 
                        onClick={(e) => { e.stopPropagation(); clearSelectedFile(); }}
                        className="font-mono text-xs uppercase"
                        disabled={generateMutation.isPending}
                      >
                        <X className="w-3 h-3 mr-2" /> Remove File
                      </Button>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center space-y-4 cursor-pointer">
                      <div className="w-16 h-16 bg-secondary text-secondary-foreground flex items-center justify-center">
                        <UploadCloud className="w-8 h-8" />
                      </div>
                      <div>
                        <p className="font-bold text-lg">Click or drag video here</p>
                        <p className="text-sm font-mono text-muted-foreground mt-2">MP4, MOV up to 500MB</p>
                      </div>
                    </div>
                  )}
                </div>
                
                {/* Right: Form */}
                <div className="flex flex-col justify-between">
                  <div className="space-y-6">
                    <ProjectPicker
                      value={project}
                      onChange={setProject}
                      disabled={generateMutation.isPending}
                    />

                    <div className="bg-secondary/50 p-4 border border-border">
                      <h4 className="font-bold uppercase text-xs tracking-wider mb-2 flex items-center gap-2">
                        <Activity className="w-3 h-3" /> Analysis Protocol
                      </h4>
                      <ul className="text-xs font-mono text-muted-foreground space-y-2">
                        <li>1. Visual extraction & frame sampling</li>
                        <li>2. AI equipment readiness detection</li>
                        <li>3. Trade issue classification</li>
                        <li>4. General Contractor action item generation</li>
                      </ul>
                    </div>
                  </div>
                  
                  <div className="mt-8">
                    <Button 
                      className="w-full h-14 text-base font-bold tracking-widest uppercase rounded-none" 
                      onClick={handleGenerate}
                      disabled={blockedReason !== null || generateMutation.isPending}
                      aria-describedby={blockedReason ? "generate-blocked-reason" : undefined}
                    >
                      {generateMutation.isPending ? (
                        <>
                          <Loader2 className="mr-2 h-5 w-5 animate-spin" />
                          Analyzing Site Data...
                        </>
                      ) : (
                        <>
                          Generate Report <ArrowRight className="ml-2 h-5 w-5" />
                        </>
                      )}
                    </Button>
                    {blockedReason && !generateMutation.isPending && (
                      <p
                        id="generate-blocked-reason"
                        className="text-center text-xs font-mono text-muted-foreground mt-3"
                      >
                        {blockedReason}
                      </p>
                    )}
                    {/* Now describes the upload, not the analysis. The request
                        ends when the video is stored, and the report is built
                        afterwards, so "do not close this window" was not just
                        stale, it told the PM to stand still for the one part of
                        the flow they no longer have to wait for. */}
                    {generateMutation.isPending && (
                      <p className="text-center text-xs font-mono text-muted-foreground mt-3 animate-pulse motion-reduce:animate-none">
                        Uploading the video. Keep this page open until it finishes.
                      </p>
                    )}
                  </div>
                </div>
                
              </div>
            </CardContent>
          </Card>
        </section>

        {/* Between the upload form and the history, because that is the reading
            order of the question a returning PM has: what happened to the one I
            sent? It renders nothing at all when there is nothing in flight. */}
        <JobStatusPanel />

        {/* History Section */}
        <section>
          <div className="flex items-center justify-between mb-6 border-b-2 border-primary pb-2">
            <h2 className="text-xl font-bold tracking-tight uppercase">Recent Inspections</h2>
            <div className="text-xs font-mono text-muted-foreground">
              {reports.length} RECORDS FOUND
            </div>
          </div>
          
          {isLoadingReports ? (
            <div className="flex justify-center p-12 text-muted-foreground">
              <Loader2 className="w-8 h-8 animate-spin" />
            </div>
          ) : reports.length === 0 ? (
            <div className="text-center p-12 border-2 border-dashed border-border bg-card">
              <FileVideo className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
              <h3 className="font-bold uppercase tracking-wider">No Reports Yet</h3>
              <p className="text-sm font-mono text-muted-foreground mt-2">Upload a video above to generate your first site readiness report.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {reports.map((report) => (
                <Link key={report.id} href={`/reports/${report.id}`}>
                  <Card className="rounded-none border-2 hover:border-primary transition-colors cursor-pointer group shadow-none">
                    <CardHeader className="p-4 pb-2">
                      <div className="flex justify-between items-start mb-2">
                        <span className="text-xs font-mono text-muted-foreground">
                          ID: {String(report.id).padStart(5, '0')}
                        </span>
                        {/* flex-shrink-0 to match the finding badges on the
                            detail page: the badge sets whitespace-nowrap, so in
                            a squeezed row it has to keep its width rather than
                            overflow the card. */}
                        <StatusBadge status={report.overall_status} className="flex-shrink-0" />
                      </div>
                      {/* No "Unnamed Project" fallback any more: every report has
                          a project, enforced by a NOT NULL foreign key, so a
                          fallback here would only ever hide a bug. */}
                      <CardTitle
                        className="text-lg font-bold group-hover:text-primary transition-colors truncate"
                        title={report.project_name}
                      >
                        {report.project_name}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="p-4 pt-0">
                      <div className="text-xs font-mono text-muted-foreground mt-2 flex items-center justify-between gap-2">
                        <span>{format(new Date(report.created_at), "MMM d, yyyy")}</span>
                        <span className="font-bold text-foreground whitespace-nowrap">{report.findings_count} FINDINGS</span>
                      </div>
                      {/* Owner. Null is a permanent state, not a loading one:
                          reports generated before ownership existed have no
                          creator, so it gets its own wording rather than a
                          skeleton or a blank space that reads as "still fetching". */}
                      <div className="text-xs font-mono text-muted-foreground mt-1.5 flex items-center gap-1.5">
                        <User className="w-3 h-3 shrink-0" aria-hidden="true" />
                        {/* min-w-0 is what makes truncate work here. A flex child
                            defaults to min-width:auto, so it refuses to shrink
                            below its text and the name pushes the card wide
                            instead of ellipsing. Real names hit this: the seeded
                            PM list includes "Ryan Williamson". */}
                        <span
                          className="truncate min-w-0"
                          title={report.created_by_name ?? "No owner recorded"}
                        >
                          {report.created_by_name ?? "No owner recorded"}
                        </span>
                      </div>
                    </CardContent>
                  </Card>
                </Link>
              ))}
            </div>
          )}
        </section>
        
      </div>
    </Layout>
  );
}
