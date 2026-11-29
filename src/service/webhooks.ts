import { createHmac } from "node:crypto";
import { z } from "zod";
export const webhookSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/ }),
  secret: z.string().min(16),
});
export type WebhookOptions = z.input<typeof webhookSchema>;
export function webhookSender(options: WebhookOptions) {
  const { url, secret } = webhookSchema.parse(options);
  return (payload: Readonly<Record<string, string>>, deliveryId: string) => {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
    return fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-yada-signature": signature,
        "x-yada-timestamp": timestamp,
        "x-yada-delivery": deliveryId,
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    }).then(
      (response) => {
        void response.body?.cancel();
        return response.status < 500 && response.status !== 429;
      },
      () => false,
    );
  };
}
