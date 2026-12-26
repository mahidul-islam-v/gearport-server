import { z } from "zod";

const environment = z.object({
  HOST: z.string().trim().min(1).default("127.0.0.1"),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535))
    .prefault("4000"),
  MONGODB_URI: z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .refine((value) => !value || /^mongodb(?:\+srv)?:\/\//.test(value))
    .prefault(""),
  MONGODB_DB: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,63}$/)
    .default("gearport"),
});

export function loadConfig(env: NodeJS.ProcessEnv) {
  const result = environment.safeParse(env);
  if (!result.success) {
    const keys = result.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Invalid environment configuration (${keys.join(", ")}).`);
  }

  const { HOST, PORT, MONGODB_URI, MONGODB_DB } = result.data;
  return { host: HOST, port: PORT, mongoUri: MONGODB_URI, mongoDb: MONGODB_DB };
}
