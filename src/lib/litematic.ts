/**
 * Minimal .litematic reader for browser use.
 * .litematic = gzip-compressed big-endian NBT. Only the fields needed for
 * rendering a block preview are decoded.
 */

type NbtValue =
  | number
  | bigint
  | string
  | Uint8Array
  | Int32Array
  | BigInt64Array
  | NbtValue[]
  | { [key: string]: NbtValue };

const TAG_END = 0;
const TAG_BYTE = 1;
const TAG_SHORT = 2;
const TAG_INT = 3;
const TAG_LONG = 4;
const TAG_FLOAT = 5;
const TAG_DOUBLE = 6;
const TAG_BYTE_ARRAY = 7;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const TAG_INT_ARRAY = 11;
const TAG_LONG_ARRAY = 12;

class NbtReader {
  private view: DataView;
  private offset = 0;

  constructor(buffer: ArrayBuffer) {
    this.view = new DataView(buffer);
  }

  private u8(): number {
    return this.view.getUint8(this.offset++);
  }

  private i8(): number {
    return this.view.getInt8(this.offset++);
  }

  private u16(): number {
    const v = this.view.getUint16(this.offset);
    this.offset += 2;
    return v;
  }

  private i16(): number {
    const v = this.view.getInt16(this.offset);
    this.offset += 2;
    return v;
  }

  private i32(): number {
    const v = this.view.getInt32(this.offset);
    this.offset += 4;
    return v;
  }

  private i64(): bigint {
    const v = this.view.getBigInt64(this.offset);
    this.offset += 8;
    return v;
  }

  private f32(): number {
    const v = this.view.getFloat32(this.offset);
    this.offset += 4;
    return v;
  }

  private f64(): number {
    const v = this.view.getFloat64(this.offset);
    this.offset += 8;
    return v;
  }

  private string(): string {
    const len = this.u16();
    const bytes = new Uint8Array(this.view.buffer, this.view.byteOffset + this.offset, len);
    this.offset += len;
    return new TextDecoder().decode(bytes);
  }

  private payload(type: number): NbtValue {
    switch (type) {
      case TAG_BYTE:
        return this.i8();
      case TAG_SHORT:
        return this.i16();
      case TAG_INT:
        return this.i32();
      case TAG_LONG:
        return this.i64();
      case TAG_FLOAT:
        return this.f32();
      case TAG_DOUBLE:
        return this.f64();
      case TAG_BYTE_ARRAY: {
        const len = this.i32();
        const out = new Uint8Array(len);
        for (let i = 0; i < len; i++) out[i] = this.u8();
        return out;
      }
      case TAG_STRING:
        return this.string();
      case TAG_LIST: {
        const itemType = this.u8();
        const len = this.i32();
        const out: NbtValue[] = [];
        for (let i = 0; i < len; i++) out.push(this.payload(itemType));
        return out;
      }
      case TAG_COMPOUND: {
        const out: { [key: string]: NbtValue } = {};
        while (true) {
          const childType = this.u8();
          if (childType === TAG_END) break;
          const name = this.string();
          out[name] = this.payload(childType);
        }
        return out;
      }
      case TAG_INT_ARRAY: {
        const len = this.i32();
        const out = new Int32Array(len);
        for (let i = 0; i < len; i++) out[i] = this.i32();
        return out;
      }
      case TAG_LONG_ARRAY: {
        const len = this.i32();
        const out = new BigInt64Array(len);
        for (let i = 0; i < len; i++) out[i] = this.i64();
        return out;
      }
      default:
        throw new Error(`Unsupported NBT tag type ${type}`);
    }
  }

  read(): NbtValue {
    const type = this.u8();
    if (type !== TAG_COMPOUND) throw new Error("Invalid litematic: root is not a compound");
    this.string(); // root name, usually empty
    return this.payload(type);
  }
}

async function gunzip(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  // .litematic is always gzip; tolerate uncompressed NBT too.
  const bytes = new Uint8Array(buffer);
  if (!(bytes[0] === 0x1f && bytes[1] === 0x8b)) return buffer;
  if (typeof DecompressionStream === "undefined") {
    throw new Error("浏览器不支持 DecompressionStream，无法解压 .litematic");
  }
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

export type Vec3 = { x: number; y: number; z: number };
export type SchematicBlock = { x: number; y: number; z: number; state: string };

export type Litematic = {
  name: string;
  author: string;
  description: string;
  size: Vec3;
  blockCount: number;
  regions: { name: string; position: Vec3; size: Vec3; blocks: SchematicBlock[] }[];
};

function asCompound(value: NbtValue | undefined, label: string): Record<string, NbtValue> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ArrayBuffer.isView(value)) {
    throw new Error(`Invalid litematic: ${label} is missing`);
  }
  return value as Record<string, NbtValue>;
}

function asVec(value: NbtValue | undefined): Vec3 {
  const c = asCompound(value, "vector");
  return {
    x: Number(c.x ?? 0),
    y: Number(c.y ?? 0),
    z: Number(c.z ?? 0),
  };
}

/** Unpack Litematica's tightly packed palette indices (min 2 bits, LSB first). */
function unpackBlockStates(states: BigInt64Array, palette: string[], count: number): number[] {
  const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, palette.length))));
  const mask = (1n << BigInt(bits)) - 1n;
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const start = BigInt(i) * BigInt(bits);
    const word = Number(start >> 6n);
    const offset = Number(start & 63n);
    let value = (BigInt.asUintN(64, states[word]) >> BigInt(offset)) & mask;
    if (offset + bits > 64 && word + 1 < states.length) {
      value |= (BigInt.asUintN(64, states[word + 1]) << BigInt(64 - offset)) & mask;
    }
    out[i] = Number(value);
  }
  return out;
}

export async function parseLitematic(buffer: ArrayBuffer): Promise<Litematic> {
  const raw = new NbtReader(await gunzip(buffer)).read();
  const metadata = asCompound(raw.Metadata, "Metadata");
  const regionsRoot = asCompound(raw.Regions, "Regions");

  const regions: Litematic["regions"] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let blockCount = 0;

  for (const [name, regionValue] of Object.entries(regionsRoot)) {
    const region = asCompound(regionValue, `region ${name}`);
    // Newer Litematica versions store mirrored axes as negative dimensions.
    // The absolute value is the real extent (matches EnclosingSize/TotalVolume).
    const rawSize = asVec(region.Size);
    const size = {
      x: Math.abs(rawSize.x),
      y: Math.abs(rawSize.y),
      z: Math.abs(rawSize.z),
    };
    const position = asVec(region.Position);
    const palette = region.BlockStatePalette;
    const states = region.BlockStates;
    if (!Array.isArray(palette) || !(states instanceof BigInt64Array)) {
      throw new Error(`Invalid litematic: region ${name} has no block data`);
    }
    // Real Litematica files store palette entries as compounds: { Name: "..." }.
    // Older/generated files may store plain strings; support both.
    const names = palette.map((p) => {
      if (p && typeof p === "object" && !Array.isArray(p) && !ArrayBuffer.isView(p)) {
        const entry = p as Record<string, NbtValue>;
        let name = String(entry.Name ?? entry.name ?? "minecraft:air");
        // Keep blockstate properties (facing/half/axis/open/...). Dropping them
        // makes every directional block miss its real model and fall back to a
        // plain cube.
        const props = entry.Properties;
        if (props && typeof props === "object" && !Array.isArray(props) && !ArrayBuffer.isView(props)) {
          const parts = Object.entries(props as Record<string, NbtValue>)
            .map(([k, v]) => `${k}=${String(v)}`)
            .sort();
          if (parts.length) name += `[${parts.join(",")}]`;
        }
        return name;
      }
      return String(p);
    });
    const volume = size.x * size.y * size.z;
    const indices = unpackBlockStates(states, names, volume);

    const blocks: SchematicBlock[] = [];
    for (let y = 0; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          const index = (y * size.z + z) * size.x + x;
          const state = names[indices[index]] ?? "minecraft:air";
          if (state === "minecraft:air" || state.startsWith("minecraft:air[")) continue;
          const bx = position.x + x;
          const by = position.y + y;
          const bz = position.z + z;
          blocks.push({ x: bx, y: by, z: bz, state });
          blockCount++;
          minX = Math.min(minX, bx);
          minY = Math.min(minY, by);
          minZ = Math.min(minZ, bz);
          maxX = Math.max(maxX, bx);
          maxY = Math.max(maxY, by);
          maxZ = Math.max(maxZ, bz);
        }
      }
    }
    regions.push({ name, position, size, blocks });
  }

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }

  return {
    name: String(metadata.Name ?? "未命名投影"),
    author: String(metadata.Author ?? ""),
    description: String(metadata.Description ?? ""),
    size: { x: maxX - minX + 1, y: maxY - minY + 1, z: maxZ - minZ + 1 },
    blockCount,
    regions,
  };
}

// ---- Real block model geometry (generated offline from vanilla assets) ----

export type ModelFace = {
  corners: [number, number, number][];
  uv: [number, number][];
  texture: string;
};
export type ModelPart = { faces: Partial<Record<"down" | "up" | "north" | "south" | "west" | "east", ModelFace>> };
export type BlockModel = {
  parts: ModelPart[];
  transparent: boolean;
  emissive: boolean;
};
export type AtlasInfo = {
  atlasW: number;
  atlasH: number;
  tile: number;
  pad: number;
  slot: number;
  atlas: Record<string, { u0: number; v0: number; u1: number; v1: number }>;
};
export type ModelAtlas = { models: Record<string, BlockModel>; atlas: AtlasInfo };

/**
 * Normalise a block state to the exact key used in models.json:
 * properties sorted alphabetically, e.g. "minecraft:end_rod[facing=east]".
 */
export function normalizeStateKey(state: string): string {
  const bracket = state.indexOf("[");
  if (bracket < 0) return state;
  const name = state.slice(0, bracket);
  const inner = state.slice(bracket + 1, state.lastIndexOf("]"));
  const props = inner.split(",").filter(Boolean).sort();
  return `${name}[${props.join(",")}]`;
}

/** Approximate a block state to a display colour. No texture pack needed. */
export function blockColor(state: string): string {
  const name = state.replace(/^minecraft:/, "").split("[")[0];
  if (/^(white|snow|quartz|calcite)/.test(name)) return "#f2f2ee";
  if (/^light_gray|^gray|^black/.test(name)) return "#8c8c8c";
  if (/grass|moss|leaf|leaves|sapling|vine|green/.test(name)) return "#5f9b46";
  if (/water|blue_ice|ice|prismarine/.test(name)) return "#4f86d6";
  if (/sand|gravel|clay|terracotta|yellow/.test(name)) return "#c9ad73";
  if (/brick|red|nether|magenta|purple/.test(name)) return "#a1534b";
  if (/gold|orange|amber|honey/.test(name)) return "#d99a2b";
  if (/diamond|cyan|emerald|lime/.test(name)) return "#4bb9a5";
  if (/glass|ice/.test(name)) return "#a9d8e8";
  if (/log|plank|wood|oak|spruce|birch|dark_oak|acacia|jungle|crimson|warped/.test(name)) {
    return "#9a6b42";
  }
  if (/stone|cobble|deepslate|and |andesite|diorite|granite|basalt|concrete|wool|bedrock/.test(name)) {
    return "#7d8085";
  }
  if (/torch|lantern|glow|light|redstone|lamp/.test(name)) return "#ffd16b";
  if (/bed|door|trapdoor|fence|rail|stair|slab|sign|chest/.test(name)) return "#a97a4f";
  // stable pseudo-colour for unknown/modded blocks
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue} 34% 58%)`;
}

export function isTransparent(state: string): boolean {
  const name = state.replace(/^minecraft:/, "").split("[")[0];
  return /glass|water|ice|leave|leaves|vine|web|barrier|slime/.test(name);
}
