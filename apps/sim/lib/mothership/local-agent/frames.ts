import type {
  MothershipStreamV1CheckpointPausePayload,
  MothershipStreamV1CompletePayload,
  MothershipStreamV1ErrorPayload,
  MothershipStreamV1TextPayload,
  MothershipStreamV1ToolCallDescriptor,
} from '@/lib/mothership/generated/mothership-stream-v1'

/** One `data:` frame of a leg, kept so a re-attach can be answered without re-running the model. */
export interface RecordedFrame {
  line: string
  /** Assistant/thinking text this frame carries, for skipping what the reader already holds. */
  textChars: number
}

type FramePayload =
  | { type: 'session'; payload: { kind: 'start' } }
  | { type: 'text'; payload: MothershipStreamV1TextPayload }
  | { type: 'tool'; payload: MothershipStreamV1ToolCallDescriptor }
  | { type: 'run'; payload: MothershipStreamV1CheckpointPausePayload }
  | { type: 'error'; payload: MothershipStreamV1ErrorPayload }
  | { type: 'complete'; payload: MothershipStreamV1CompletePayload }

export const SSE_DONE_LINE = 'data: [DONE]\n\n'

/**
 * Writes mothership-stream-v1 envelopes. `seq` continues across a turn's legs because the
 * reader drops any frame whose `seq` is not greater than the last it saw.
 */
export class FrameWriter {
  private readonly encoder = new TextEncoder()
  readonly frames: RecordedFrame[] = []

  constructor(
    private readonly streamId: string,
    private readonly chatId: string | undefined,
    private seq: number,
    private readonly sink: (chunk: Uint8Array) => void
  ) {}

  get lastSeq(): number {
    return this.seq
  }

  emit(frame: FramePayload): void {
    this.seq += 1
    const envelope = {
      v: 1,
      type: frame.type,
      seq: this.seq,
      ts: new Date().toISOString(),
      stream: { streamId: this.streamId, ...(this.chatId ? { chatId: this.chatId } : {}) },
      payload: frame.payload,
    }
    const line = `data: ${JSON.stringify(envelope)}\n\n`
    const textChars = frame.type === 'text' ? frame.payload.text.length : 0
    this.frames.push({ line, textChars })
    this.sink(this.encoder.encode(line))
  }

  done(): void {
    this.sink(this.encoder.encode(SSE_DONE_LINE))
  }
}

/**
 * The lines a re-attach must receive: every non-text frame, and text only past the
 * `receivedTextChars` the reader already holds. A text frame the reader holds in part is
 * cut to its unseen suffix.
 */
export function framesAfterReceipt(frames: RecordedFrame[], receivedTextChars: number): string[] {
  const lines: string[] = []
  let seen = 0
  for (const frame of frames) {
    if (frame.textChars === 0) {
      lines.push(frame.line)
      continue
    }
    const start = seen
    seen += frame.textChars
    if (seen <= receivedTextChars) continue
    if (start >= receivedTextChars) {
      lines.push(frame.line)
      continue
    }
    lines.push(trimTextFrame(frame.line, receivedTextChars - start))
  }
  return lines
}

function trimTextFrame(line: string, skipChars: number): string {
  const envelope = JSON.parse(line.slice('data: '.length)) as {
    payload: MothershipStreamV1TextPayload
  }
  const payload = { ...envelope.payload, text: envelope.payload.text.slice(skipChars) }
  return `data: ${JSON.stringify({ ...envelope, payload })}\n\n`
}
