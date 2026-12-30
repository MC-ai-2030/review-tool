import { prisma } from "@/app/lib/prisma";
import { NextRequest } from "next/server";

const WEBHOOK_URL = "https://reviews-verified.com/api/webhooks/shopify";

async function getAccessToken(domain: string, clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(`https://${domain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Token ophalen mislukt: ${err}`);
  }

  const data = await res.json();
  return data.access_token;
}

// Connect Shopify: get token via client_credentials + register webhook
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { shopifyDomain, clientId, clientSecret } = await request.json();

  if (!shopifyDomain || !clientId || !clientSecret) {
    return Response.json({ error: "Shopify domein, Client ID en Client Secret zijn verplicht" }, { status: 400 });
  }

  const domain = shopifyDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "");

  // Get access token via client_credentials
  let accessToken: string;
  try {
    accessToken = await getAccessToken(domain, clientId, clientSecret);
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Ongeldige credentials" },
      { status: 400 }
    );
  }

  // Verify by fetching shop info
  const shopRes = await fetch(`https://${domain}/admin/api/2024-01/shop.json`, {
    headers: { "X-Shopify-Access-Token": accessToken },
  });

  if (!shopRes.ok) {
    return Response.json({ error: "Kon geen verbinding maken met de Shopify store." }, { status: 400 });
  }

  // Fetch existing webhooks to check for duplicates
  const existingRes = await fetch(`https://${domain}/admin/api/2024-01/webhooks.json`, {
    headers: { "X-Shopify-Access-Token": accessToken },
  });
  const existingWebhooks: { webhooks: { id: number; topic: string; address: string }[] } = existingRes.ok
    ? await existingRes.json()
    : { webhooks: [] };

  // Register or reuse webhook for orders/create
  let webhookId = "";
  const existingOrder = existingWebhooks.webhooks.find(
    (w) => w.topic === "orders/create" && w.address === WEBHOOK_URL
  );

  if (existingOrder) {
    webhookId = String(existingOrder.id);
  } else {
    const webhookRes = await fetch(`https://${domain}/admin/api/2024-01/webhooks.json`, {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        webhook: {
          topic: "orders/create",
          address: WEBHOOK_URL,
          format: "json",
        },
      }),
    });

    if (!webhookRes.ok) {
      const err = await webhookRes.text();
      return Response.json({ error: webhookErrorMessage(webhookRes.status, err) }, { status: 400 });
    }

    const webhookData = await webhookRes.json();
    webhookId = String(webhookData.webhook.id);
  }

  // Register or reuse webhook for checkouts/create (abandoned checkout)
  let checkoutWebhookId = "";
  const existingCheckout = existingWebhooks.webhooks.find(
    (w) => w.topic === "checkouts/create" && w.address === WEBHOOK_URL
  );

  if (existingCheckout) {
    checkoutWebhookId = String(existingCheckout.id);
  } else {
    try {
      const checkoutRes = await fetch(`https://${domain}/admin/api/2024-01/webhooks.json`, {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": accessToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          webhook: {
            topic: "checkouts/create",
            address: WEBHOOK_URL,
            format: "json",
          },
        }),
      });
      if (checkoutRes.ok) {
        const checkoutData = await checkoutRes.json();
        checkoutWebhookId = String(checkoutData.webhook.id);
      }
    } catch {
      // Checkout webhook optional — may require read_checkouts scope
    }
  }

  // Save to database
  await prisma.brand.update({
    where: { id },
    data: {
      shopifyDomain: domain,
      shopifyClientId: clientId,
      shopifyClientSecret: clientSecret,
      shopifyAccessToken: accessToken,
      webhookId,
      checkoutWebhookId,
      emailEnabled: true,
    },
  });

  return Response.json({ success: true, webhookId, checkoutWebhookId });
}

// Disconnect Shopify: remove webhook
export async function DELETE(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const brand = await prisma.brand.findUniqueOrThrow({ where: { id } });

  if (brand.shopifyDomain && brand.shopifyAccessToken) {
    if (brand.webhookId) {
      await fetch(`https://${brand.shopifyDomain}/admin/api/2024-01/webhooks/${brand.webhookId}.json`, {
        method: "DELETE", headers: { "X-Shopify-Access-Token": brand.shopifyAccessToken },
      }).catch(() => {});
    }
    if (brand.checkoutWebhookId) {
      await fetch(`https://${brand.shopifyDomain}/admin/api/2024-01/webhooks/${brand.checkoutWebhookId}.json`, {
        method: "DELETE", headers: { "X-Shopify-Access-Token": brand.shopifyAccessToken },
      }).catch(() => {});
    }
  }

  await prisma.brand.update({
    where: { id },
    data: {
      shopifyDomain: "",
      shopifyClientId: "",
      shopifyClientSecret: "",
      shopifyAccessToken: "",
      webhookId: "",
      checkoutWebhookId: "",
      emailEnabled: false,
    },
  });

  return Response.json({ success: true });
}

// Translate Shopify's webhook errors into instructions the store owner can act on.
function webhookErrorMessage(status: number, body: string): string {
  const text = body.toLowerCase();
  if (text.includes("protected customer data")) {
    return "Shopify weigert de koppeling: de app heeft nog geen toegang tot klantgegevens. Ga in dev.shopify.com naar je app → Settings → Access requests, klik bij Protected customer data access op Manage, selecteer de klantgegevens met de velden Name en Email en klik op Request access. Shopify keurt dit direct goed. Klik daarna opnieuw op Koppelen.";
  }
  if (status === 403 || text.includes("scope")) {
    return "Shopify weigert de koppeling: de app mist een API scope. Zet bij Versions in dev.shopify.com de scopes read_orders en read_checkouts aan, release een nieuwe versie en klik daarna opnieuw op Koppelen.";
  }
  return `Webhook registratie bij Shopify mislukt (status ${status}). Melding van Shopify: ${body.slice(0, 300)}`;
}
