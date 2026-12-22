import type {
  EventInput,
  EventMatch,
  EventSource,
  PolicyAction,
  PolicyRule,
  PolicySpec,
} from "./contracts.ts";

export function sourceId(source: EventSource): string {
  return JSON.stringify([source.kind, source.instanceId]);
}

export function validatePolicy(
  spec: PolicySpec,
  sources: readonly EventSource[],
  maxWindowMs: number,
): void {
  if (
    !fields(spec, ["schemaVersion", "rules", "defaultAction"]) ||
    spec.schemaVersion !== 1 ||
    !Array.isArray(spec.rules)
  ) {
    throw new TypeError("Invalid policy");
  }
  validateAction(spec.defaultAction, maxWindowMs);
  if (
    spec.defaultAction.kind !== "record" &&
    spec.defaultAction.kind !== "ignore"
  ) {
    throw new TypeError("Invalid default action");
  }
  const ids = new Set<string>();
  for (const rule of spec.rules as readonly PolicyRule[]) {
    if (
      !fields(rule, ["id", "match", "action"]) ||
      !nonempty(rule.id) ||
      ids.has(rule.id)
    ) {
      throw new TypeError("Rule IDs must be nonempty and unique");
    }
    ids.add(rule.id);
    validateMatch(rule.match, sources);
    validateAction(rule.action, maxWindowMs);
  }
}

function validateAction(action: PolicyAction, maxWindowMs: number): void {
  if (!isObject(action)) {
    throw new TypeError("Invalid policy action");
  }
  switch (action.kind) {
    case "record":
    case "ignore":
      if (fields(action, ["kind"])) return;
      break;
    case "notify_now":
      if (
        fields(action, ["kind", "via"]) &&
        (action.via === "template" || action.via === "model")
      ) {
        return;
      }
      break;
    case "digest":
      if (
        fields(action, ["kind", "windowMs", "groupBy"]) &&
        Number.isSafeInteger(action.windowMs) &&
        action.windowMs > 0 &&
        action.windowMs <= maxWindowMs &&
        (action.groupBy === "source" || action.groupBy === "entity")
      ) {
        return;
      }
  }
  throw new TypeError("Invalid policy action");
}

function validateMatch(
  match: EventMatch,
  sources: readonly EventSource[],
): void {
  if (
    !fields(match, [
      "sourceKind",
      "sourceInstanceId",
      "kind",
      "modality",
      "attributeEquals",
    ]) ||
    ![match.sourceKind, match.sourceInstanceId, match.kind].every(
      (field) => field === undefined || nonempty(field),
    ) ||
    (match.modality !== undefined &&
      match.modality !== "text" &&
      match.modality !== "audio" &&
      match.modality !== "image") ||
    (match.attributeEquals !== undefined &&
      !validAttributes(match.attributeEquals))
  ) {
    throw new TypeError("Invalid rule match");
  }
  if (
    (match.sourceKind !== undefined || match.sourceInstanceId !== undefined) &&
    !sources.some(
      (source) =>
        (match.sourceKind === undefined || source.kind === match.sourceKind) &&
        (match.sourceInstanceId === undefined ||
          source.instanceId === match.sourceInstanceId),
    )
  ) {
    throw new TypeError("Rule refers to an unregistered source");
  }
}

export function firstMatchingRule(
  policy: PolicySpec,
  event: EventInput,
): PolicyRule | undefined {
  return policy.rules.find(({ match }) => matches(match, event));
}

function matches(match: EventMatch, event: EventInput): boolean {
  return (
    (match.sourceKind === undefined ||
      match.sourceKind === event.source.kind) &&
    (match.sourceInstanceId === undefined ||
      match.sourceInstanceId === event.source.instanceId) &&
    (match.kind === undefined || match.kind === event.kind) &&
    (match.modality === undefined ||
      match.modality === event.payload.modality) &&
    Object.entries(match.attributeEquals ?? {}).every(
      ([key, value]) =>
        event.attributes !== undefined &&
        Object.hasOwn(event.attributes, key) &&
        event.attributes[key] === value,
    )
  );
}

export function validateEvent(event: EventInput): void {
  if (
    !fields(event, [
      "schemaVersion",
      "source",
      "eventId",
      "kind",
      "entity",
      "occurredAtMs",
      "attributes",
      "payload",
    ]) ||
    event.schemaVersion !== 1 ||
    !fields(event.source, ["kind", "instanceId"]) ||
    ![
      event.source.kind,
      event.source.instanceId,
      event.eventId,
      event.kind,
    ].every(nonempty) ||
    (event.occurredAtMs !== undefined &&
      !Number.isSafeInteger(event.occurredAtMs)) ||
    (event.attributes !== undefined && !validAttributes(event.attributes))
  ) {
    throw new TypeError("Invalid event");
  }
  const entity = event.entity;
  if (
    entity !== undefined &&
    (!fields(entity, ["id", "revision"]) ||
      !nonempty(entity.id) ||
      (entity.revision !== undefined && !Number.isSafeInteger(entity.revision)))
  ) {
    throw new TypeError("Invalid entity");
  }
  const payload = event.payload;
  if (!isObject(payload)) throw new TypeError("Invalid event payload");
  if (payload.evidence !== undefined && !validEvidence(payload.evidence)) {
    throw new TypeError("Invalid evidence reference");
  }
  switch (payload.modality) {
    case "text":
      if (
        fields(payload, ["modality", "text", "evidence"]) &&
        typeof payload.text === "string"
      )
        return;
      break;
    case "audio":
      if (
        fields(payload, ["modality", "evidence", "transcript"]) &&
        payload.evidence !== undefined &&
        (payload.transcript === undefined ||
          typeof payload.transcript === "string")
      )
        return;
      break;
    case "image":
      if (
        fields(payload, ["modality", "evidence", "description"]) &&
        payload.evidence !== undefined &&
        (payload.description === undefined ||
          typeof payload.description === "string")
      )
        return;
      break;
  }
  throw new TypeError("Invalid event payload");
}

function validEvidence(value: unknown): boolean {
  return (
    fields(value, ["uri", "mediaType"]) &&
    nonempty(value.uri) &&
    nonempty(value.mediaType)
  );
}

function validAttributes(value: unknown): boolean {
  return (
    isObject(value) &&
    Object.values(value).every(
      (item) =>
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item)),
    )
  );
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fields(
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> {
  return (
    isObject(value) && Object.keys(value).every((key) => allowed.includes(key))
  );
}
