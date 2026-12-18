/**
 * Worker inbound SPLIT (catch-all → worker).
 *
 * The CF Email Routing catch-all is repointed at this Worker's email() handler,
 * so EVERY address now arrives here. email() must decide per message:
 *   - recipient IS a managed mailbox (D1) → store it (handleInbound via waitUntil)
 *   - recipient is NOT managed            → forward to FALLBACK_FORWARD so the
 *     prior catch-all→acejou27 behavior is preserved. A non-managed message must
 *     NEVER be dropped.
 *
 * These tests pin that branching contract by mocking the two collaborators
 * (getMailboxByAddress + handleInbound) and asserting which path runs.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Env, Mailbox } from "../src/types";

// Mock the DB classifier and the storage handler so we observe ONLY the routing
// decision made by email() — not D1/R2 side effects.
// Spread the real module so only getMailboxByAddress is stubbed. This keeps the
// mocked `../src/db` registry complete — every other export (getMailboxesForUser,
// meRoutes' deps, etc.) stays real — so if vitest's module registry is shared
// with a sibling suite, the partial mock can never leave those exports undefined.
vi.mock("../src/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db")>();
  return {
    ...actual,
    getMailboxByAddress: vi.fn(),
  };
});
vi.mock("../src/email/inbound", () => ({
  handleInbound: vi.fn().mockResolvedValue(undefined),
}));

import worker from "../src/index";
import { getMailboxByAddress } from "../src/db";
import { handleInbound } from "../src/email/inbound";

const FALLBACK = "acejou27@example.com";

/** A fake ForwardableEmailMessage with the surface email() touches. */
function fakeMessage(
  to: string,
  forward = vi.fn().mockResolvedValue(undefined),
  setReject = vi.fn(),
) {
  return {
    to,
    from: "sender@example.com",
    raw: new ReadableStream<Uint8Array>(),
    rawSize: 0,
    headers: new Headers(),
    forward,
    setReject,
    reply: vi.fn(),
  } as unknown as ForwardableEmailMessage;
}

/** A fake ExecutionContext capturing waitUntil promises so we can await them. */
function fakeCtx() {
  const promises: Promise<unknown>[] = [];
  const waitUntil = vi.fn((p: Promise<unknown>) => {
    promises.push(Promise.resolve(p));
  });
  const ctx = {
    waitUntil,
    passThroughOnException: vi.fn(),
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, waitUntil, settle: () => Promise.allSettled(promises) };
}

const env = { FALLBACK_FORWARD: FALLBACK } as unknown as Env;

/** A resolved mailbox row; only `address` matters to email(). */
function mailbox(address: string): Mailbox {
  return { address: address.trim().toLowerCase() } as unknown as Mailbox;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("email() inbound split", () => {
  it("stores managed mail via waitUntil(handleInbound) and does NOT forward", async () => {
    vi.mocked(getMailboxByAddress).mockImplementation(async (_env, a) => mailbox(a));
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("priss@movo.com.my", forward);
    const { ctx, waitUntil, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    // Managed → handleInbound runs, exactly one waitUntil, no forward.
    expect(handleInbound).toHaveBeenCalledTimes(1);
    expect(handleInbound).toHaveBeenCalledWith(message, env);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(forward).not.toHaveBeenCalled();
  });

  it("stores routed mail with CF copies before forwarding it to Microsoft 365", async () => {
    vi.mocked(getMailboxByAddress).mockImplementation(async (_env, a) => mailbox(a));
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("hello@movo.com.my", forward);
    const { ctx, waitUntil, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(handleInbound).toHaveBeenCalledWith(message, env, [
      "priss@movo.com.my",
      "suzanne@movo.com.my",
    ]);
    expect(handleInbound).toHaveBeenCalledTimes(1);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledWith("hello@movocommy.onmicrosoft.com");
  });

  it("routes the customer service address and keeps the Priss/Suzanne copies", async () => {
    vi.mocked(getMailboxByAddress).mockImplementation(async (_env, a) => mailbox(a));
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("customerservice@movo.com.my", forward);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(handleInbound).toHaveBeenCalledWith(message, env, [
      "priss@movo.com.my",
      "suzanne@movo.com.my",
    ]);
    expect(forward).toHaveBeenCalledWith(
      "customerservice@movocommy.onmicrosoft.com",
    );
  });

  it("routes an alias by its TARGET mailbox: CF copies + target's Microsoft 365 address", async () => {
    vi.mocked(getMailboxByAddress).mockResolvedValue(
      mailbox("customerservice@movo.com.my"),
    );
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("Service@movo.com.my", forward);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(handleInbound).toHaveBeenCalledWith(message, env, [
      "priss@movo.com.my",
      "suzanne@movo.com.my",
    ]);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(
      "customerservice@movocommy.onmicrosoft.com",
    );
    expect(forward).not.toHaveBeenCalledWith(FALLBACK);
  });

  it.each([
    "finance@movo.com.my",
    "refund@movo.com.my",
    "merchantpayment@movo.com.my",
    "movopartnerpayment@movo.com.my",
  ])("routes %s to the Finance Microsoft 365 mailbox", async (recipient) => {
    vi.mocked(getMailboxByAddress).mockImplementation(async (_env, a) => mailbox(a));
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage(recipient, forward);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(forward).toHaveBeenCalledWith("finance@movocommy.onmicrosoft.com");
  });

  it("forwards non-managed mail to FALLBACK_FORWARD exactly once and does NOT store", async () => {
    vi.mocked(getMailboxByAddress).mockResolvedValue(null);
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("stranger@movo.com.my", forward);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(FALLBACK);
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("treats a getMailboxByAddress failure as non-managed and forwards (never drops)", async () => {
    vi.mocked(getMailboxByAddress).mockRejectedValue(new Error("D1 down"));
    const forward = vi.fn().mockResolvedValue(undefined);
    const message = fakeMessage("oops@movo.com.my", forward);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, env, ctx);
    await settle();

    expect(forward).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledWith(FALLBACK);
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("does not let a forward rejection escape email(), and does NOT also store", async () => {
    vi.mocked(getMailboxByAddress).mockResolvedValue(null);
    const forward = vi.fn().mockRejectedValue(new Error("forward failed"));
    const message = fakeMessage("stranger@movo.com.my", forward);
    const { ctx, settle } = fakeCtx();

    // The forward path rejected — email() must catch it (no unhandled throw).
    await expect(worker.email!(message, env, ctx)).resolves.toBeUndefined();
    await settle();

    expect(forward).toHaveBeenCalledTimes(1);
    // A forward rejection must NOT fall through into the storage path.
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("rejects non-managed mail when FALLBACK_FORWARD is unset instead of dropping it", async () => {
    vi.mocked(getMailboxByAddress).mockResolvedValue(null);
    const forward = vi.fn().mockResolvedValue(undefined);
    const setReject = vi.fn();
    const message = fakeMessage("stranger@movo.com.my", forward, setReject);
    const { ctx, settle } = fakeCtx();

    await worker.email!(message, {} as Env, ctx);
    await settle();

    expect(setReject).toHaveBeenCalledWith("temporary configuration error");
    expect(forward).not.toHaveBeenCalled();
    expect(handleInbound).not.toHaveBeenCalled();
  });
});
