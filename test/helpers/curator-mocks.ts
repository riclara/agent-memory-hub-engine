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
  TrackContextRecord,
  TrackDictamen,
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
  profileText = "profile mock";
  /** Si se define, distill() lanza (simula provider caído). */
  failDistill = false;
  distillCalls = 0;
  /**
   * Etapa 7 v2 (consolidación incremental): input recibido en cada llamada
   * a groundTracks() — los records del grupo + su contexto dirigido.
   */
  trackCalls: {
    candidatos: { texto: string; tipo: RecordType | null; state: string }[];
    contexto: TrackContextRecord[];
  }[] = [];
  /** Dictámenes programados; si está vacío, todo "skip". */
  trackDictamenes: TrackDictamen[] = [];
  /** Si se define, groundTracks() lanza (simula grupo que no se recupera). */
  failTrackGroup = false;
  /** P2-11: records recibidos en cada corrida de las etapas 7–8. */
  profileCalls: CuratorRecordInput[][] = [];
  /** Etapa 8 v2: tracks recibidos en cada refreshProfile. */
  profileTrackCalls: { titulo: string; resumen: string }[][] = [];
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

  /** Gap 2.2: veredictos de fidelidad; vacío = todos fieles. */
  fidelityVerdicts: {
    indice: number;
    fiel: boolean;
    confidence: number;
    motivo?: string;
  }[] = [];
  /** Gap 2.2: cantidad de llamadas a verificarFidelidad (1 por lote). */
  fidelityCalls = 0;

  async verificarFidelidad(
    material: { id: string; text: string }[],
    records: { texto: string; raw_ids: string[] }[],
    opts?: ProviderCallOptions,
  ): Promise<{ indice: number; fiel: boolean; confidence: number; motivo?: string }[]> {
    void material;
    void opts;
    this.fidelityCalls += 1;
    if (this.fidelityVerdicts.length > 0) return this.fidelityVerdicts;
    return records.map((_, i) => ({ indice: i, fiel: true, confidence: 0.9 }));
  }

  async groundTracks(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      state: string;
    }[],
    context: TrackContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<TrackDictamen[]> {
    void opts;
    this.trackCalls.push({ candidatos: candidates, contexto: context });
    if (this.failTrackGroup) {
      throw new Error("provider caído (mock)");
    }
    if (this.trackDictamenes.length > 0) return this.trackDictamenes;
    return candidates.map((_, i) => ({
      indice: i,
      accion: "skip" as const,
      track_id: null,
      titulo: "",
      resumen: "",
      narrativa: "",
    }));
  }

  async refreshProfile(
    _current?: string | null,
    tracks: { titulo: string; resumen: string }[] = [],
    records: CuratorRecordInput[] = [],
    opts?: ProviderCallOptions,
    _maxChars?: number,
  ): Promise<string> {
    void _current;
    void opts;
    void _maxChars;
    this.profileTrackCalls.push(tracks);
    this.profileCalls.push(records);
    return this.profileText;
  }
}