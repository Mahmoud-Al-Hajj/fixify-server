import { AI_STATUS, type AiStatus } from "../../constants/ai-status";
import type { ServiceType } from "../../constants/service-type";
import type { Diagnosis } from "../intake/ai/diagnosis-schema";

// What a booking from an intake session takes from it (docs/ai-plan.md §7,
// §13.2). Pure, so the whole derivation table is unit-tested.

const MAX_DESCRIPTION_CHARS = 2000;

interface DerivedBookingFields {
  usedDiagnosis: boolean;
  serviceType: ServiceType | null;
  estimatedDurationMinutes: number | null;
  parts: Diagnosis["suggestedParts"];
}

// The diagnosis is used only when it is done and the customer kept its trade.
// A diagnosis with a null category never matches a chosen one.
export function deriveBookingFields(
  session: { aiStatus: AiStatus; diagnosis: Diagnosis | null },
  chosenCategoryName: string
): DerivedBookingFields {
  const d = session.aiStatus === AI_STATUS.DONE ? session.diagnosis : null;
  if (d && d.category === chosenCategoryName) {
    return {
      usedDiagnosis: true,
      serviceType: d.serviceType,
      estimatedDurationMinutes: d.durationMinutes,
      parts: d.suggestedParts,
    };
  }
  return {
    usedDiagnosis: false,
    serviceType: null,
    estimatedDurationMinutes: null,
    parts: [],
  };
}

export interface DescriptionTurn {
  body: string | null;
  audioSeconds: number | null;
}

// The customer's turns in order, a blank line between them: a turn's text,
// else "Voice note (0:42)" for a voice note (the provider plays it on the
// issue card); a photo-only turn adds nothing. null when no turn has text or
// a voice note.
export function buildDescription(
  turns: readonly DescriptionTurn[]
): string | null {
  const text = turns
    .map(({ body, audioSeconds }) => {
      const trimmed = body?.trim();
      if (trimmed) return trimmed;
      return audioSeconds === null
        ? null
        : `Voice note (${clock(audioSeconds)})`;
    })
    .filter((part): part is string => part !== null)
    .join("\n\n");
  return text ? text.slice(0, MAX_DESCRIPTION_CHARS) : null;
}

// 42 -> "0:42", 60 -> "1:00".
function clock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
