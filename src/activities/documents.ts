/**
 * Document validation / extraction activity.
 *
 * Stands in for whatever the real pipeline is (OCR, classifier, doc service).
 * The contract that matters to the workflow: it is retryable, it takes a
 * storage reference rather than bytes, and it either returns extracted facts or
 * throws with a reason the child workflow records as REJECTED.
 */
import { readFile } from 'node:fs/promises';
import { log } from '@temporalio/activity';

export interface ValidateDocumentInput {
  appId: string;
  ruleId: string;
  docType: string;
  filename: string;
  storageRef: string;
  contentHash: string;
}

export interface ValidateDocumentResult {
  valid: boolean;
  reason?: string;
  extracted: Record<string, number | string>;
}

/**
 * A document is "valid" here when it is non-empty and its bytes are readable.
 * Extraction pulls simple `key: value` lines out of text-ish documents so the
 * demo can show verified income actually moving the capacity number.
 */
export async function validateDocument(
  input: ValidateDocumentInput
): Promise<ValidateDocumentResult> {
  let bytes: Buffer;
  try {
    bytes = await readFile(input.storageRef);
  } catch (err) {
    // A missing file is worth retrying: ingestion may still be flushing it.
    throw new Error(`Unable to read ${input.storageRef}: ${(err as Error).message}`);
  }

  if (bytes.length === 0) {
    return { valid: false, reason: 'Document is empty', extracted: {} };
  }

  const extracted = extractFacts(bytes, input.docType);
  log.info('Validated document', {
    appId: input.appId,
    ruleId: input.ruleId,
    filename: input.filename,
    bytes: bytes.length,
    extractedKeys: Object.keys(extracted),
  });

  return { valid: true, extracted };
}

/** Very small "extractor": reads `Key: 1234` lines from text-like payloads. */
export function extractFacts(bytes: Buffer, docType: string): Record<string, number | string> {
  const facts: Record<string, number | string> = { docType };
  const text = bytes.subarray(0, 64 * 1024).toString('utf8');
  const pattern = /^\s*([A-Za-z][A-Za-z ._-]{2,40}?)\s*:\s*([^\n\r]+)$/gm;
  for (const match of text.matchAll(pattern)) {
    const key = match[1].trim().toLowerCase().replace(/[ ._-]+/g, '_');
    const rawValue = match[2].trim();
    const numeric = Number(rawValue.replace(/[$,]/g, ''));
    facts[key] = Number.isFinite(numeric) && rawValue !== '' ? numeric : rawValue;
  }
  return facts;
}
