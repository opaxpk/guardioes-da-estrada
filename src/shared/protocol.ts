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

/** Mensagens do servidor para a app, pelo WebSocket. */
export type ServerMessage =
  | { t: "members"; members: Member[] }
  | { t: "attention"; from: string }
  | { t: "kicked"; reason: string };

/** Mensagens da app para o servidor, pelo WebSocket. */
export type ClientMessage =
  | { t: "ping" }
  | { t: "speaking"; on: boolean }
  | { t: "muted"; on: boolean }
  | { t: "role"; pid: string; role: Role }
  | { t: "attention" };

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
