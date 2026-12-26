import { isIP } from "node:net";

import { z } from "zod";

export const smtpAddress = z
  .email()
  .max(254)
  .refine((value) => !/\s/.test(value))
  .transform((value) => {
    const domainStart = value.lastIndexOf("@") + 1;
    return value.slice(0, domainStart) + value.slice(domainStart).toLowerCase();
  });
const settings = z
  .object({
    host: z
      .string()
      .refine(
        (value) => isIP(value) !== 0 || z.hostname().safeParse(value).success,
      ),
    port: z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(65535)),
    security: z.enum(["starttls", "tls", "none"]).default("starttls"),
    from: smtpAddress,
    user: z.string().min(1).optional(),
    pass: z.string().min(1).optional(),
  })
  .refine(
    ({ host, user, pass, security }) =>
      Boolean(user) === Boolean(pass) &&
      (security !== "none" ||
        ((host === "127.0.0.1" || host === "::1") && !user)),
  );

export type CompletionSmtpConfig = z.infer<typeof settings>;

export function loadCompletionSmtp(env: NodeJS.ProcessEnv) {
  const result = settings.safeParse({
    host: env.SMTP_HOST?.trim(),
    port: env.SMTP_PORT?.trim(),
    security: env.SMTP_SECURITY?.trim() || undefined,
    from: env.SMTP_FROM?.trim(),
    user: env.SMTP_USER?.trim() || undefined,
    pass: env.SMTP_PASS || undefined,
  });
  return result.success ? result.data : undefined;
}
