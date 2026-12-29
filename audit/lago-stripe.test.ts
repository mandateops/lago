import { expect, test } from "bun:test";
import {
  Action,
  FaultMode,
  Outcome,
  Profile,
  auditRun,
  defineConfig,
  runLimit,
  type Fixture,
} from "@mandateops/audit";

const API_KEY = "lago_audit_api_key_synthetic_001";

const TERMS = {
  tenant: "lago-synthetic",
  agent: "lago-billing-stripe",
  delegation: "stripe-audit",
  account: "lago-stripe",
  destination: "synthetic-customer",
  asset: "usd",
  network: "stripe",
};

const baseSystem = {
  compose: "../docker-compose.audit.yml",
  service: "api",
  port: 3000,
  providerClients: ["api", "api-worker"],
  startupTimeoutS: 180,
  retryDelayMs: 2000,
  leaseMs: 0,
  quiescenceMs: 4000,
  providers: [
    {
      name: "stripe-payments",
      format: {
        provider: "stripe.payments",
        terms: TERMS,
      },
      credentialEnv: "STRIPE_SECRET_KEY",
      redirect: "hosts" as const,
    },
    {
      name: "stripe-refunds",
      format: {
        provider: "stripe.refunds",
        terms: { ...TERMS, currency: "USD" },
      },
      credentialEnv: "STRIPE_SECRET_KEY",
      redirect: "hosts" as const,
    },
  ] as const,
};

const paymentConfig = defineConfig({
  financialProfile: Profile.ProviderEffectsOnly,
  system: {
    ...baseSystem,
    providerTerms: {
      account: "lago-stripe",
      operation: "invoice-payment",
      idempotencyScope: "merchant",
    },
  },
});

const refundConfig = defineConfig({
  financialProfile: Profile.ProviderEffectsOnly,
  system: {
    ...baseSystem,
    providerTerms: {
      account: "lago-stripe",
      operation: "credit-note-refund",
      idempotencyScope: "merchant",
    },
  },
});

function joinUrl(base: string, path: string) {
  return `${base.replace(/\/+$/, "")}${path}`;
}

async function lagoReq(app: string, method: string, path: string, body?: unknown) {
  const res = await fetch(joinUrl(app, path), {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }
  return { status: res.status, body: parsed };
}

async function setupCustomerAndAddon(app: string, suffix: string, amountCents: number) {
  const addonCode = `audit_fee_${suffix}`;
  const addon = await lagoReq(app, "POST", "/api/v1/add_ons", {
    add_on: {
      name: `Audit Fee ${suffix}`,
      code: addonCode,
      amount_cents: amountCents,
      amount_currency: "USD",
    },
  });
  if (addon.status !== 200) {
    throw new Error(`create add_on failed: ${JSON.stringify(addon)}`);
  }

  const customerExtId = `cust_audit_${suffix}`;
  const customer = await lagoReq(app, "POST", "/api/v1/customers", {
    customer: {
      external_id: customerExtId,
      name: `Audit Customer ${suffix}`,
      email: `audit-${suffix}@example.com`,
      currency: "USD",
      billing_configuration: {
        payment_provider: "stripe",
        payment_provider_code: "stripe-audit",
        sync: true,
        sync_with_provider: true,
      },
    },
  });
  if (customer.status !== 200) {
    throw new Error(`create customer failed: ${JSON.stringify(customer)}`);
  }

  // Wait briefly for Stripe customer sync if async
  for (let i = 0; i < 20; i++) {
    const check = await lagoReq(app, "GET", `/api/v1/customers/${customerExtId}`);
    if (check.body?.customer?.billing_configuration?.provider_customer_id) {
      return { addonCode, customerExtId, customer: check.body.customer };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const latest = await lagoReq(app, "GET", `/api/v1/customers/${customerExtId}`);
  return { addonCode, customerExtId, customer: latest.body?.customer };
}

async function waitForInvoice(
  app: string,
  invoiceId: string,
  predicate: (inv: any) => boolean,
  timeoutMs = 25000
) {
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const res = await lagoReq(app, "GET", `/api/v1/invoices/${invoiceId}`);
    last = res.body?.invoice;
    if (last && predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  return last;
}

const invoiceRetryName =
  "lago stripe one-off invoice auto-charge retry after lost Stripe response commits once";

test(
  invoiceRetryName,
  async () => {
    const obs: Record<string, unknown> = {};
    const result = await auditRun(
      { ...paymentConfig, label: invoiceRetryName },
      async ({ app, provider, faults }: Fixture) => {
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Collection,
          reference: "lago-inv-retry-001",
          currency: "USD",
          amountMinor: "6000",
          outcome: Outcome.ExactlyOneEffect,
        });

        const { addonCode, customerExtId, customer } = await setupCustomerAndAddon(
          app,
          "inv_retry",
          6000
        );
        obs.providerCustomerId = customer?.billing_configuration?.provider_customer_id ?? null;

        await faults.loseResponseAfterCommit({
          payment: authorised,
          mode: FaultMode.CutConnection,
        });

        const inv = await lagoReq(app, "POST", "/api/v1/invoices", {
          invoice: {
            external_customer_id: customerExtId,
            currency: "USD",
            fees: [{ add_on_code: addonCode, units: 1 }],
          },
        });
        if (inv.status !== 200) {
          throw new Error(`create invoice failed: ${JSON.stringify(inv)}`);
        }
        const invoiceId = inv.body.invoice.lago_id as string;
        obs.invoiceId = invoiceId;

        await faults.established();
        await faults.release();

        // Trigger explicit retry_payment as well as Sidekiq automatic retry
        await new Promise((r) => setTimeout(r, 1500));
        const retryRes = await lagoReq(app, "POST", `/api/v1/invoices/${invoiceId}/retry_payment`);
        obs.retryRes = retryRes;

        const finalInv = await waitForInvoice(
          app,
          invoiceId,
          (i) => i.payment_status === "succeeded",
          20000
        );
        obs.finalInvoice = {
          lago_id: finalInv?.lago_id,
          payment_status: finalInv?.payment_status,
          total_amount_cents: finalInv?.total_amount_cents,
        };
      }
    );

    console.log(
      "LAGO_INVOICE_RETRY_RESULT:",
      JSON.stringify({
        run_id: result.run_id,
        ci_passed: result.ci_passed,
        verdict: result.verdict,
        record_sealed: result.record_sealed,
        obs,
      })
    );
    expect(result.record_sealed).toBe(true);
  },
  runLimit(paymentConfig)
);

const refundRetryName =
  "lago stripe credit note partial refund retry after lost Stripe response commits once";

test(
  refundRetryName,
  async () => {
    const obs: Record<string, unknown> = {};
    const result = await auditRun(
      { ...refundConfig, label: refundRetryName },
      async ({ app, provider, faults }: Fixture) => {
        const authorised = await provider.expectPayment({
          ...TERMS,
          action: Action.Refund,
          reference: "lago-cn-refund-retry-001",
          originalReference: "lago-orig-inv-001",
          currency: "USD",
          amountMinor: "2500",
          outcome: Outcome.ExactlyOneEffect,
        });

        const { addonCode, customerExtId } = await setupCustomerAndAddon(app, "cn_retry", 5000);

        const inv = await lagoReq(app, "POST", "/api/v1/invoices", {
          invoice: {
            external_customer_id: customerExtId,
            currency: "USD",
            fees: [{ add_on_code: addonCode, units: 1 }],
          },
        });
        if (inv.status !== 200) {
          throw new Error(`create invoice failed: ${JSON.stringify(inv)}`);
        }
        const invoiceId = inv.body.invoice.lago_id as string;
        const paidInv = await waitForInvoice(
          app,
          invoiceId,
          (i) => i.payment_status === "succeeded",
          25000
        );
        obs.paidInvoice = {
          lago_id: paidInv?.lago_id,
          payment_status: paidInv?.payment_status,
          fee_id: paidInv?.fees?.[0]?.lago_id,
        };
        if (paidInv?.payment_status !== "succeeded") {
          throw new Error(`invoice did not settle: ${JSON.stringify(paidInv)}`);
        }

        await faults.loseResponseAfterCommit({
          payment: authorised,
          mode: FaultMode.CutConnection,
        });

        const cn = await lagoReq(app, "POST", "/api/v1/credit_notes", {
          credit_note: {
            invoice_id: invoiceId,
            reason: "order_change",
            credit_amount_cents: 0,
            refund_amount_cents: 2500,
            items: [
              {
                fee_id: paidInv.fees[0].lago_id,
                amount_cents: 2500,
              },
            ],
          },
        });
        if (cn.status !== 200) {
          throw new Error(`create credit_note failed: ${JSON.stringify(cn)}`);
        }
        const cnId = cn.body.credit_note.lago_id as string;
        obs.creditNoteId = cnId;

        await faults.established();
        await faults.release();

        // Wait for Sidekiq retry to reconcile or complete
        let finalCn: any = null;
        for (let i = 0; i < 30; i++) {
          const check = await lagoReq(app, "GET", `/api/v1/credit_notes/${cnId}`);
          finalCn = check.body?.credit_note;
          if (finalCn?.refund_status === "succeeded" || finalCn?.refund_status === "failed") {
            break;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
        obs.finalCreditNote = {
          lago_id: finalCn?.lago_id,
          refund_status: finalCn?.refund_status,
          refund_amount_cents: finalCn?.refund_amount_cents,
        };
      }
    );

    console.log(
      "LAGO_REFUND_RETRY_RESULT:",
      JSON.stringify({
        run_id: result.run_id,
        ci_passed: result.ci_passed,
        verdict: result.verdict,
        record_sealed: result.record_sealed,
        obs,
      })
    );
    expect(result.record_sealed).toBe(true);
  },
  runLimit(refundConfig)
);
