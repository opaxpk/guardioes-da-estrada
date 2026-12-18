import type { VoiceMode } from "./voice";

const K = {
  name: "gde.nome",
  clubKey: "gde.chave",
  clientId: "gde.cliente",
  mode: "gde.modo",
  sensitivity: "gde.sensibilidade",
  spoken: "gde.avisos",
  location: "gde.localizacao",
} as const;

function get(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function set(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // modo privado: fica só nesta sessão
  }
}

export const store = {
  get name() {
    return get(K.name) ?? "";
  },
  set name(v: string) {
    set(K.name, v);
  },
  get clubKey() {
    return get(K.clubKey);
  },
  set clubKey(v: string | null) {
    set(K.clubKey, v);
  },
  get clientId() {
    let id = get(K.clientId);
    if (!id) {
      id = crypto.randomUUID();
      set(K.clientId, id);
    }
    return id;
  },
  get mode(): VoiceMode {
    const m = get(K.mode);
    return m === "open" || m === "ptt" || m === "music" ? m : "auto";
  },
  set mode(v: VoiceMode) {
    set(K.mode, v);
  },
  get sensitivity() {
    const n = Number(get(K.sensitivity));
    return n >= 1 && n <= 10 ? n : 5;
  },
  set sensitivity(v: number) {
    set(K.sensitivity, String(v));
  },
  get shareLocation() {
    return get(K.location) !== "0";
  },
  set shareLocation(v: boolean) {
    set(K.location, v ? "1" : "0");
  },
  get spoken() {
    return get(K.spoken) !== "0";
  },
  set spoken(v: boolean) {
    set(K.spoken, v ? "1" : "0");
  },
};
