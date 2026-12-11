const confidenceLevels = ['confirmed', 'likely', 'uncertain'] as const;
type Confidence = typeof confidenceLevels[number];

export type TranscriptCorrection = {
  heard: string;
  corrected: string | null;
  confidence: Confidence;
};

export type TranscriptReview = {
  sourceInputId: string;
  corrections: TranscriptCorrection[];
};

export const TRANSCRIPT_REVIEW_REQUIRED =
  'Review the voice transcript before sending its brief. Pass --transcript-corrections with a JSON array of {heard, corrected, confidence}, or [] if no words changed or are doubtful. Confidence is confirmed, likely or uncertain. Use null for an uncertain phrase with no proposed replacement. Nothing was sent.';

function phrase(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 500 && !!value.trim() && !/[\r\n]/.test(value);
}

export function readTranscriptCorrections(value: unknown, sourceWords?: string | null): TranscriptCorrection[] {
  if (sourceWords === null) throw new Error('Transcript corrections need a work request for an exact Inbox message.');
  if (!Array.isArray(value) || value.length > 100)
    throw new Error('Transcript corrections must be an array of at most 100 phrases.');
  return value.map(entry => {
    const { heard, corrected, confidence } = entry ?? {};
    if (!phrase(heard) || !confidenceLevels.includes(confidence)
      || !(phrase(corrected) || (corrected === null && confidence === 'uncertain')))
      throw new Error('Each transcript correction needs heard and corrected phrases and a valid confidence.');
    if (sourceWords !== undefined && !sourceWords.includes(heard))
      throw new Error('Each heard phrase must appear verbatim in the retained Inbox message.');
    return { heard, corrected, confidence };
  });
}

export function withTranscriptCorrections(words: string, review: TranscriptReview): string {
  if (!review.corrections.length) return words;
  const entries = review.corrections.map(entry => {
    const replacement = entry.corrected === null ? 'no replacement proposed' : JSON.stringify(entry.corrected);
    return `- Heard ${JSON.stringify(entry.heard)} → ${replacement} (${entry.confidence})`;
  });
  return `Transcript corrections for the Inbox words below (dispatch assessment)\n${entries.join('\n')}\n\n${words}`;
}
