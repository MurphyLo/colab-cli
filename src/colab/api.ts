import { z } from 'zod';

export enum SubscriptionTier {
  NONE = 0,
  PRO = 1,
  PRO_PLUS = 2,
}

const COLAB_GAPI_SUB_TIERS = [
  'SUBSCRIPTION_TIER_UNSPECIFIED',
  'SUBSCRIPTION_TIER_NONE',
  'SUBSCRIPTION_TIER_PRO',
  'SUBSCRIPTION_TIER_PRO_PLUS',
] as const;
type ColabGapiSubscriptionTier = (typeof COLAB_GAPI_SUB_TIERS)[number];

export enum Variant {
  DEFAULT = 'DEFAULT',
  GPU = 'GPU',
  TPU = 'TPU',
}

const COLAB_GAPI_VARIANTS = [
  'VARIANT_UNSPECIFIED',
  'VARIANT_GPU',
  'VARIANT_TPU',
] as const;
type ColabGapiVariant = (typeof COLAB_GAPI_VARIANTS)[number];

export enum Shape {
  STANDARD = 0,
  HIGHMEM = 1,
}

export enum AuthType {
  DFS_EPHEMERAL = 'dfs_ephemeral',
  AUTH_USER_EPHEMERAL = 'auth_user_ephemeral',
}
export const AUTH_TYPE_TO_API = {
  [AuthType.DFS_EPHEMERAL]: 'ACCESS_TOKEN_TYPE_DFS_EPHEMERAL',
  [AuthType.AUTH_USER_EPHEMERAL]: 'ACCESS_TOKEN_TYPE_AUTH_USER_EPHEMERAL',
} as const;
export const AUTH_TYPE_VALUES = ['dfs_ephemeral', 'auth_user_ephemeral'] as const;

function normalizeSubTier(tier: ColabGapiSubscriptionTier): SubscriptionTier {
  switch (tier) {
    case 'SUBSCRIPTION_TIER_PRO':
      return SubscriptionTier.PRO;
    case 'SUBSCRIPTION_TIER_PRO_PLUS':
      return SubscriptionTier.PRO_PLUS;
    default:
      return SubscriptionTier.NONE;
  }
}

function normalizeVariant(variant: ColabGapiVariant): Variant {
  switch (variant) {
    case 'VARIANT_GPU': return Variant.GPU;
    case 'VARIANT_TPU': return Variant.TPU;
    case 'VARIANT_UNSPECIFIED': return Variant.DEFAULT;
  }
}

export const Accelerator = z.object({
  variant: z.enum(COLAB_GAPI_VARIANTS).transform(normalizeVariant),
  models: z
    .array(z.string().toUpperCase())
    .optional()
    .transform((models) => models ?? []),
});

export const ConsumptionUserInfoSchema = z.object({
  subscriptionTier: z
    .enum(COLAB_GAPI_SUB_TIERS)
    .transform(normalizeSubTier),
  paidComputeUnitsBalance: z.number(),
  eligibleAccelerators: z.array(Accelerator),
  ineligibleAccelerators: z.array(Accelerator),
  consumptionRateHourly: z.number(),
  assignmentsCount: z.number(),
  freeCcuQuotaInfo: z
    .object({
      // Is only defined when there is no paid CCU balance remaining.
      remainingTokens: z
        .string()
        .optional()
        .refine(
          (val) => {
            if (val === undefined) return true;
            return Number.isSafeInteger(Number(val));
          },
          { message: 'Value too large to be a safe integer for JavaScript' },
        )
        .transform((val) => (val !== undefined ? Number(val) : undefined)),
      nextRefillTimestampSec: z.number().optional(),
    })
    .optional(),
});
export type ConsumptionUserInfo = z.infer<typeof ConsumptionUserInfoSchema>;

const DEFAULT_TOKEN_TTL_SECONDS = 3600;

export const RuntimeProxyTokenSchema = z
  .object({
    token: z.string(),
    tokenTtl: z.string(),
    url: z.string(),
  })
  .transform(({ tokenTtl, ...rest }) => {
    const tokenExpiresInSeconds = Number(tokenTtl.slice(0, -1));
    return {
      ...rest,
      tokenExpiresInSeconds:
        Number.isNaN(tokenExpiresInSeconds) || tokenExpiresInSeconds <= 0
          ? DEFAULT_TOKEN_TTL_SECONDS
          : tokenExpiresInSeconds,
    };
  });
export type RuntimeProxyToken = z.infer<typeof RuntimeProxyTokenSchema>;

// ---------------------------------------------------------------------------
// Colab public API (colaboratory.googleapis.com)
// ---------------------------------------------------------------------------

const VARIANT_FROM_API = {
  VARIANT_CPU: Variant.DEFAULT,
  VARIANT_GPU: Variant.GPU,
  VARIANT_TPU: Variant.TPU,
} as const;
export const VARIANT_TO_API = {
  [Variant.DEFAULT]: 'VARIANT_CPU',
  [Variant.GPU]: 'VARIANT_GPU',
  [Variant.TPU]: 'VARIANT_TPU',
} as const;
export const SHAPE_TO_API = {
  [Shape.STANDARD]: 'SHAPE_STANDARD',
  [Shape.HIGHMEM]: 'SHAPE_HIGHMEM',
} as const;

const RuntimeSpecKeySchema = z.object({
  variant: z
    .string()
    .transform((v) => VARIANT_FROM_API[v as keyof typeof VARIANT_FROM_API] ?? Variant.DEFAULT),
  /** `NONE` for CPU runtimes. */
  accelerator: z.string().toUpperCase(),
  shape: z
    .string()
    .transform((s) => (s === SHAPE_TO_API[Shape.HIGHMEM] ? Shape.HIGHMEM : Shape.STANDARD)),
});

export const RuntimeSpecsSchema = z.object({
  runtimeSpecs: z
    .array(z.object({ key: RuntimeSpecKeySchema, eligible: z.boolean().optional() }))
    .optional()
    .transform((specs) => specs ?? []),
});
export type RuntimeSpec = z.infer<typeof RuntimeSpecsSchema>['runtimeSpecs'][number];

const RUNTIME_NAME_PREFIX = 'runtimes/';

export const RuntimeSchema = z
  .object({
    name: z.string(),
    runtimeSpec: RuntimeSpecKeySchema,
    connectionInfo: z.object({
      endpoint: z.string(),
      url: z.string(),
      token: z.string(),
      expireTime: z.coerce.date(),
    }),
  })
  .transform(({ name, runtimeSpec, connectionInfo }) => ({
    /**
     * The public API's resource ID. It is the notebook's hash for runtimes
     * created in the Colab web UI, so it can outlive a VM and come back with
     * a different `endpoint`. The endpoint is what identifies a VM.
     */
    id: name.startsWith(RUNTIME_NAME_PREFIX) ? name.slice(RUNTIME_NAME_PREFIX.length) : name,
    endpoint: connectionInfo.endpoint,
    variant: runtimeSpec.variant,
    accelerator: runtimeSpec.accelerator,
    machineShape: runtimeSpec.shape,
    proxy: {
      url: connectionInfo.url,
      token: connectionInfo.token,
      tokenExpiry: connectionInfo.expireTime,
    },
  }));
export type Runtime = z.infer<typeof RuntimeSchema>;

export const ListRuntimesResponseSchema = z.object({
  runtimes: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .transform((runtimes) =>
      (runtimes ?? [])
        // Not connectable (yet), so there is nothing to show or act on.
        .filter((r) => r.name && r.connectionInfo)
        .map((r) => RuntimeSchema.parse(r)),
    ),
});

const ErrorDetailSchema = z
  .object({
    reason: z.string().optional(),
    metadata: z.record(z.string(), z.string()).optional(),
  })
  // A detail of another type may use these names differently.
  .catch({});

/** `google.rpc.Status`, the error of a long-running operation. */
const StatusSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional(),
  details: z.array(ErrorDetailSchema).optional(),
});
export type OperationStatus = z.infer<typeof StatusSchema>;

export const CreateRuntimeOperationSchema = z.object({
  name: z.string().optional(),
  done: z.boolean().optional(),
  error: StatusSchema.optional(),
  response: RuntimeSchema.optional(),
});
export type CreateRuntimeOperation = z.infer<typeof CreateRuntimeOperationSchema>;

/** The JSON body of a failed Google API request. */
export const ApiErrorBodySchema = z.object({ error: StatusSchema });

export const KernelSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    last_activity: z.string(),
    execution_state: z.string(),
    connections: z.number(),
  })
  .transform(({ last_activity, execution_state, ...rest }) => ({
    ...rest,
    lastActivity: last_activity,
    executionState: execution_state,
  }));
export type Kernel = z.infer<typeof KernelSchema>;

export interface CredentialsPropagationResult {
  success: boolean;
  /** Where the user grants consent, when that is what is missing. */
  unauthorizedRedirectUri?: string;
}

/** Information about memory usage on a Colab runtime. */
export const MemorySchema = z
  .object({
    totalBytes: z.number().optional(),
    freeBytes: z.number().optional(),
  })
  .transform(({ totalBytes, freeBytes }) => ({
    totalBytes: totalBytes ?? 0,
    freeBytes: freeBytes ?? 0,
  }));
export type Memory = z.infer<typeof MemorySchema>;

/** Information about a GPU on a Colab runtime. */
export const GpuInfoSchema = z
  .object({
    name: z.string().optional(),
    memoryUsedBytes: z.number().optional(),
    memoryTotalBytes: z.number().optional(),
    gpuUtilization: z.number().optional(),
    memoryUtilization: z.number().optional(),
    everUsed: z.boolean().optional(),
  })
  .transform(({ memoryUsedBytes, memoryTotalBytes, ...rest }) => ({
    ...rest,
    memoryUsedBytes: memoryUsedBytes ?? 0,
    memoryTotalBytes: memoryTotalBytes ?? 0,
  }));
export type GpuInfo = z.infer<typeof GpuInfoSchema>;

/** Information about a filesystem on a Colab runtime. */
export const FilesystemSchema = z
  .object({
    label: z.string().optional(),
    totalBytes: z.number().optional(),
    usedBytes: z.number().optional(),
  })
  .transform(({ totalBytes, usedBytes, ...rest }) => ({
    ...rest,
    totalBytes: totalBytes ?? 0,
    usedBytes: usedBytes ?? 0,
  }));
export type Filesystem = z.infer<typeof FilesystemSchema>;

/** Information about a disk on a Colab runtime. */
export const DiskSchema = z.object({
  filesystem: FilesystemSchema.optional().transform(
    (filesystem) => filesystem ?? { totalBytes: 0, usedBytes: 0 },
  ),
});
export type Disk = z.infer<typeof DiskSchema>;

/** The schema for resources (RAM, disk, GPU) on a Colab runtime. */
export const ResourcesSchema = z.object({
  memory: MemorySchema.optional().transform(
    (memory) => memory ?? { totalBytes: 0, freeBytes: 0 },
  ),
  disks: z.array(DiskSchema),
  gpus: z
    .array(GpuInfoSchema)
    .optional()
    .transform((val) => val ?? []),
});
export type Resources = z.infer<typeof ResourcesSchema>;

/** The schema for the Jupyter server status (`/api/status`) on a Colab runtime. */
export const JupyterStatusSchema = z.object({
  started: z.coerce.date(),
  last_activity: z.coerce.date().optional(),
});
export type JupyterStatus = z.infer<typeof JupyterStatusSchema>;

export function variantToMachineType(variant: Variant): string {
  switch (variant) {
    case Variant.DEFAULT: return 'CPU';
    case Variant.GPU: return 'GPU';
    case Variant.TPU: return 'TPU';
  }
}

export function shapeToMachineShape(shape: Shape): string {
  switch (shape) {
    case Shape.HIGHMEM: return 'High-RAM';
    case Shape.STANDARD:
    default: return 'Standard';
  }
}

const HIGHMEM_ONLY_ACCELERATORS = new Set([
  'H100',
  'G4',
  'L4',
  'V28',
  'V5E1',
  'V6E1',
]);

export function isHighMemOnlyAccelerator(accelerator?: string): boolean {
  return accelerator !== undefined && HIGHMEM_ONLY_ACCELERATORS.has(accelerator);
}
