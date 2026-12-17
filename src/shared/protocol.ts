// Tipos partilhados entre a app (browser) e o servidor (Worker + Durable Object).

export const MAX_MEMBERS = 10;
export const NAME_MAX = 20;
export const CLUB_ROOM = "clube";
/** Letras sem confusões (sem I, O, 0, 1) para os códigos de convidados. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 4;

export type Role = "batedor" | "vassoura" | null;

export interface SessionDescription {
  type: "offer" | "answer";
  sdp: string;
}

export interface Member {
  pid: string;
  name: string;
  role: Role;
  /** Já está a enviar voz para o servidor. */
  publishing: boolean;
  speaking: boolean;
  muted: boolean;
  /** Ligação ao canal ativa (WebSocket aberto). */
  online: boolean;
  guest: boolean;
}

export interface JoinRequest {
  name: string;
  clientId: string;
  clubKey?: string;
  version: string;
}

export interface JoinResponse {
  pid: string;
  token: string;
  members: Member[];
}

export interface PublishRequest {
  offer: SessionDescription;
  mid: string;
}

export interface PublishResponse {
  answer: SessionDescription;
}

export interface SubscribeRequest {
  pids: string[];
}

export interface SubscribeResponse {
  tracks: { pid: string; mid: string }[];
  offer: SessionDescription | null;
}

export interface RenegotiateRequest {
  answer: SessionDescription;
}

export interface UnsubscribeRequest {
  mids: string[];
}

export interface GuestRoomResponse {
  code: string;
  expiresAt: number;
}

export interface ApiErrorBody {
  error: string;
  message: string;
}

export interface Position {
  pid: string;
  lat: number;
  lng: number;
  /** Precisão em metros. */
  acc: number;
  /** Velocidade em km/h, se o telemóvel a der. */
  kmh: number | null;
  at: number;
}

export type AlertKind = "paragem" | "combustivel" | "perigo" | "esperem";

export const ALERTS: Record<AlertKind, { label: string; say: (name: string) => string }> = {
  paragem: { label: "Paragem", say: (n) => `${n} pede paragem` },
  combustivel: { label: "Combustível", say: (n) => `${n} precisa de combustível` },
  perigo: { label: "Perigo", say: (n) => `Atenção, ${n} avisa perigo na estrada` },
  esperem: { label: "Esperem", say: (n) => `${n} pede para esperarem` },
};

export function isAlertKind(v: unknown): v is AlertKind {
  return typeof v === "string" && v in ALERTS;
}

/** Mensagens do servidor para a app, pelo WebSocket. */
export type ServerMessage =
  | { t: "members"; members: Member[] }
  | { t: "attention"; from: string }
  | { t: "alert"; from: string; pid: string; kind: AlertKind }
  | { t: "positions"; positions: Position[] }
  | { t: "pos"; position: Position }
  | { t: "kicked"; reason: string };

/** Mensagens da app para o servidor, pelo WebSocket. */
export type ClientMessage =
  | { t: "ping" }
  | { t: "speaking"; on: boolean }
  | { t: "muted"; on: boolean }
  | { t: "role"; pid: string; role: Role }
  | { t: "attention" }
  | { t: "alert"; kind: AlertKind }
  | { t: "pos"; lat: number; lng: number; acc: number; kmh: number | null };

export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  return name.length > 0 ? name : null;
}

export function isGuestCode(raw: string): boolean {
  if (raw.length !== CODE_LENGTH) return false;
  return [...raw].every((c) => CODE_ALPHABET.includes(c));
}

export function normalizeCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
