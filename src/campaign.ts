export interface CampaignSource {
  id: string;
  fileName: string;
  startedAt: number;
  durationMs: number;
}

export interface CampaignProblem {
  title: string;
  type: string;
  description: string;
  startMs: number;
  endMs: number;
  center?: number;
}

export interface CampaignDraft {
  game: string;
  overview: string;
  shortReview: string;
  headline?: string;
  problems: CampaignProblem[];
  framing: 'fit' | 'crop';
  center: number;
}

export interface CampaignExport {
  id: string;
  analysisId: string;
  game: string;
  createdAt: number;
  status: 'queued' | 'rendering' | 'complete' | 'failed';
  progress: number;
  error?: string;
}
