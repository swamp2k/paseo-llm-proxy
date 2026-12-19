# Cloudflare Tunnel + Access Setup Guide

Expose your Unraid `paseo-llm-proxy` container (`http://192.168.50.50:8787`) safely to Cloudflare Workers without opening any router ports, using Cloudflare Tunnel and a Cloudflare Access Service Token.

---

## 1. Publish the container through your existing Unraid Tunnel

1. Open [dash.cloudflare.com](https://dash.cloudflare.com/) → left sidebar: **Networking** → **Tunnels**  
   *(direct shortcut: `https://dash.cloudflare.com/?to=/:account/tunnels`)*
2. Select your existing Unraid tunnel (e.g. `CloudflaredTunnel`).
3. Open the **Routes** tab → click **Add route** → select **Published application**.
4. Set:
   - **Subdomain:** `llm`
   - **Domain:** `jeppesen.cc` *(or your domain)*
   - **Service URL:** `http://192.168.50.50:8787`
5. Click **Save**.

---

## 2. Create a Service Token

1. Left sidebar: **Zero Trust** → **Access controls** → **Service credentials** → **Service Tokens**.
2. Click **Create Service Token**.
3. Set **Name** to `paseo-llm-proxy`, choose a **Service Token Duration**, and click **Generate token**.
4. Copy and save both values immediately (**Client Secret** is only shown once):
   - `CF-Access-Client-Id`
   - `CF-Access-Client-Secret` *(starts with `cfast_...`)*

---

## 3. Lock Down the Hostname with Cloudflare Access

1. Left sidebar: **Zero Trust** → **Access controls** → **Applications**.
2. Click **Add an application** → select **Self-hosted**.
3. Set **Application name** to `Paseo LLM Proxy` and add hostname `llm.jeppesen.cc`.
4. Go to **Policies** → **Create new policy**:
   - **Policy name:** `Allow Proxy Service Token`
   - **Action:** **Service Auth**  
     *(Important: must be **Service Auth**, NOT **Allow** — otherwise Cloudflare intercepts API requests with a browser login page.)*
   - **Include:** **Selector** = `Service token`, **Value** = `paseo-llm-proxy`
5. Save the policy, verify it is attached to the application, and save the application.

---

## 4. Verify End-to-End

- Opening `https://llm.jeppesen.cc/health` without headers should return `HTTP 403` from Cloudflare Access.
- Testing with your Service Token headers should return `HTTP 200` and `{"ok":true,"paseo":{"ok":true,...}}`:

```bash
bash -c 'read -rp "CF-Access-Client-Id: " CF_ID && read -rsp "CF-Access-Client-Secret: " CF_SECRET && echo "" && curl -i -H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET" https://llm.jeppesen.cc/health'
```

---

## 5. Wire into Cloudflare Workers

Store the three secrets on each Worker (`wrangler secret put`):
- `PASEO_PROXY_KEY` *(found in Unraid Docker → `paseo-llm-proxy` → Edit)*
- `CF_ACCESS_CLIENT_ID`
- `CF_ACCESS_CLIENT_SECRET`

And set `[vars]` in `wrangler.toml`:
```toml
PASEO_PROXY_URL = "https://llm.jeppesen.cc"
```
