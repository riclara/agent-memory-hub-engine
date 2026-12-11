// H6: mocks de los providers del curador (sin red).
import type {
  CuratorLLMProvider,
  CuratorRecordInput,
  Decision,
  DecisionProvider,
  DecisionQuestion,
  DistillContextRecord,
  DistilledRecord,
  GroundDecision,
  ProviderCallOptions,
  TrackProposal,
} from "../../src/curator/types.js";
import type { RecordType } from "../../src/memory/types.js";

/** DecisionProvider programable: una respuesta por pregunta (cola). */
export class MockDecisionProvider implements DecisionProvider {
  readonly id = "mock-decision";
  private queue: Decision[] = [];
  readonly calls: DecisionQuestion[] = [];

  /** Encola una respuesta; si se agota, devuelve low-confidence no. */
  script(...decisions: Decision[]): this {
    this.queue.push(...decisions);
    return this;
  }

  async decide(
    question: DecisionQuestion,
    opts?: ProviderCallOptions,
  ): Promise<Decision> {
    this.calls.push(question);
    // Mocks que quieran exercise el aborto pueden esperar opts.signal.
    void opts;
    return (
      this.queue.shift() ?? {
        yes: false,
        confidence: 0.1,
        reason: "mock agotado",
      }
    );
  }
}

/** CuratorLLMProvider programable. */
export class MockCuratorLLM implements CuratorLLMProvider {
  readonly id = "mock-llm";
  distilled: DistilledRecord[] = [];
  trackProposals: TrackProposal[] = [];
  profileText = "profile mock";
  /** Si se define, distill() lanza (simula provider caído). */
  failDistill = false;
  distillCalls = 0;
  /** P2-11: input recibido en cada corrida de las etapas 7–8. */
  trackCalls: CuratorRecordInput[][] = [];
  profileCalls: CuratorRecordInput[][] = [];
  /**
   * Grounding progresivo (etapa 4b): input recibido en cada llamada a
   * ground() — los candidatos del grupo + el contexto dirigido.
   */
  groundCalls: {
    candidatos: {
      texto: string;
      tipo: RecordType | null;
      keywords: string[];
    }[];
    contexto: DistillContextRecord[];
  }[] = [];
  /** Decisiones de grounding programadas; si está vacío, todo "store". */
  grounded: GroundDecision[] = [];

  async distill(
    batch: { id: string; text: string }[],
    opts?: ProviderCallOptions,
  ): Promise<DistilledRecord[]> {
    void opts;
    this.distillCalls += 1;
    if (this.failDistill) {
      throw new Error("provider caído (mock)");
    }
    // Por defecto: un record por raw con provenance real.
    if (this.distilled.length > 0) return this.distilled;
    return batch.map((r) => ({
      texto: `destilado de: ${r.text}`,
      tipo: "fact" as RecordType,
      keywords: [],
      raw_ids: [r.id],
      accion: "store" as const,
      target_id: null,
    }));
  }

  async ground(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      keywords: string[];
    }[],
    contexto: DistillContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<GroundDecision[]> {
    void opts;
    this.groundCalls.push({ candidatos: candidates, contexto });
    if (this.grounded.length > 0) return this.grounded;
    return candidates.map((_, i) => ({
      indice: i,
      accion: "store" as const,
      target_id: null,
    }));
  }

  async consolidateTracks(
    records: CuratorRecordInput[],
    _existing?: unknown,
    opts?: ProviderCallOptions,
  ): Promise<TrackProposal[]> {
    void _existing;
    void opts;
    this.trackCalls.push(records);
    return this.trackProposals;
  }

  async refreshProfile(
    _current?: string | null,
    records: CuratorRecordInput[] = [],
    opts?: ProviderCallOptions,
  ): Promise<string> {
    void _current;
    void opts;
    this.profileCalls.push(records);
    return this.profileText;
  }
}