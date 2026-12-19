#!/usr/bin/env node

// apps/server/src/index.ts
import { existsSync as existsSync12 } from "node:fs";
import { createServer } from "node:net";

// apps/server/src/assets/AssetStore.ts
import { existsSync as existsSync2, readFileSync as readFileSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join3 } from "node:path";

// apps/server/src/paths.ts
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
function appHome() {
  const dir = process.env.MSL_HOME || join(homedir(), ".minecraft-schematic-lab");
  mkdirSync(dir, { recursive: true });
  return dir;
}
function appDir(...parts2) {
  const dir = join(appHome(), ...parts2);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function minecraftDir() {
  if (process.env.MINECRAFT_DIR) return process.env.MINECRAFT_DIR;
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "minecraft");
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), ".minecraft");
  return join(homedir(), ".minecraft");
}

// apps/server/src/assets/buildPack.ts
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { strFromU8, unzipSync } from "fflate";
var ATLAS_COLUMNS = 64;
var TILE = 16;
var PREFIX = "assets/minecraft/";
function wanted(name) {
  if (!name.startsWith(PREFIX)) return false;
  const rest = name.slice(PREFIX.length);
  return rest.startsWith("blockstates/") && rest.endsWith(".json") || rest.startsWith("models/block/") && rest.endsWith(".json") || rest.startsWith("textures/block/") && rest.endsWith(".png");
}
function alphaClass(data) {
  let cut = false;
  for (let i = 3; i < data.length; i += 4) {
    const a = data[i];
    if (a > 0 && a < 255) return 2;
    if (a === 0) cut = true;
  }
  return cut ? 1 : 0;
}
function averageColor(data) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
    n++;
  }
  if (n === 0) return 8421504;
  return Math.round(r / n) << 16 | Math.round(g / n) << 8 | Math.round(b / n);
}
async function buildPack(version, jar, progress) {
  progress(`Reading Minecraft ${version} block models and textures\u2026`);
  const files = unzipSync(jar, { filter: (f) => wanted(f.name) });
  const blockstates = {};
  const models = {};
  const textureFiles = [];
  for (const [path2, bytes] of Object.entries(files)) {
    const rest = path2.slice(PREFIX.length);
    if (rest.startsWith("blockstates/")) {
      blockstates[rest.slice(12, -5)] = JSON.parse(strFromU8(bytes));
    } else if (rest.startsWith("models/")) {
      models[rest.slice(7, -5)] = JSON.parse(strFromU8(bytes));
    } else {
      textureFiles.push([rest.slice(15, -4), bytes]);
    }
  }
  if (Object.keys(blockstates).length === 0) {
    throw new Error(`The Minecraft ${version} client has no flattened block models (needs 1.13+).`);
  }
  textureFiles.sort((a, b) => a[0].localeCompare(b[0]));
  const names = ["missing", ...textureFiles.map(([n]) => n)];
  const rows = Math.ceil(names.length / ATLAS_COLUMNS);
  const atlas = createCanvas(ATLAS_COLUMNS * TILE, rows * TILE);
  const actx = atlas.getContext("2d");
  actx.imageSmoothingEnabled = false;
  const alpha = [0];
  const avg = [16711935];
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      actx.fillStyle = x < 8 !== y < 8 ? "#f800f8" : "#000000";
      actx.fillRect(x, y, 1, 1);
    }
  }
  const tile = createCanvas(TILE, TILE);
  const tctx = tile.getContext("2d");
  tctx.imageSmoothingEnabled = false;
  for (let i = 0; i < textureFiles.length; i++) {
    const [, bytes] = textureFiles[i];
    const layer = i + 1;
    try {
      const img = await loadImage(Buffer.from(bytes));
      const frame = Math.min(img.width, img.height);
      tctx.clearRect(0, 0, TILE, TILE);
      tctx.drawImage(img, 0, 0, img.width, frame, 0, 0, TILE, TILE);
      const pixels = tctx.getImageData(0, 0, TILE, TILE);
      alpha.push(alphaClass(pixels.data));
      avg.push(averageColor(pixels.data));
      actx.putImageData(
        pixels,
        layer % ATLAS_COLUMNS * TILE,
        Math.floor(layer / ATLAS_COLUMNS) * TILE
      );
    } catch {
      alpha.push(0);
      avg.push(16711935);
    }
  }
  progress(`Packed ${names.length} textures.`);
  return {
    data: {
      manifest: { version, textures: names, alpha, avg, columns: ATLAS_COLUMNS },
      blockstates,
      models
    },
    atlas: await atlas.encode("png")
  };
}

// apps/server/src/assets/clientJar.ts
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";
var MANIFEST = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
function checkVersion(version) {
  if (!/^[0-9a-z][0-9a-z._-]*$/i.test(version) || version.includes(".."))
    throw new Error(`Invalid Minecraft version "${version}".`);
  return version;
}
function findLocalJar(version) {
  checkVersion(version);
  const candidates = [
    join2(appDir("jars"), `${version}.jar`),
    join2(minecraftDir(), "versions", version, `${version}.jar`)
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}
async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(3e4) });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return await res.json();
}
async function downloadClientJar(version, progress) {
  checkVersion(version);
  progress(`Fetching the Minecraft ${version} version list\u2026`);
  const manifest = await fetchJson(MANIFEST);
  const entry = manifest.versions.find((v) => v.id === version);
  if (!entry) throw new Error(`Mojang does not list a version "${version}".`);
  const meta = await fetchJson(entry.url);
  const { url, sha1, size } = meta.downloads.client;
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 6e4) });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const chunks = [];
  let received = 0;
  const reader = res.body.getReader();
  let lastReport = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (received - lastReport > 1e6) {
      lastReport = received;
      progress(
        `Downloading Minecraft ${version} textures\u2026 ${Math.round(received / size * 100)}%`,
        received / size
      );
    }
  }
  const buffer = Buffer.concat(chunks);
  const digest = createHash("sha1").update(buffer).digest("hex");
  if (digest !== sha1) throw new Error("The downloaded client jar failed its checksum; try again.");
  const target = join2(appDir("jars"), `${version}.jar`);
  writeFileSync(`${target}.part`, buffer);
  renameSync(`${target}.part`, target);
  return target;
}
async function obtainClientJar(version, progress) {
  const local = findLocalJar(version);
  if (local) {
    progress(`Using the Minecraft ${version} install found on this computer.`);
    return readFileSync(local);
  }
  if (process.env.MSL_OFFLINE === "1")
    throw new Error(`Minecraft ${version} is not installed and downloads are disabled.`);
  return readFileSync(await downloadClientJar(version, progress));
}

// packages/catalog/data/catalog.json
var catalog_default = { source: "PrismarineJS/minecraft-data (master)", generatedAt: "2026-10-15", versions: [{ id: "26.3", dataVersion: 5023, dataset: "pc/26.1" }, { id: "26.2", dataVersion: 4903, dataset: "pc/26.1" }, { id: "26.1.2", dataVersion: 4790, dataset: "pc/26.1" }, { id: "26.1.1", dataVersion: 4788, dataset: "pc/26.1" }, { id: "26.1", dataVersion: 4786, dataset: "pc/26.1" }, { id: "1.21.11", dataVersion: 4671, dataset: "pc/1.21.11" }, { id: "1.21.10", dataVersion: 4556, dataset: "pc/1.21.9" }, { id: "1.21.9", dataVersion: 4554, dataset: "pc/1.21.9" }, { id: "1.21.8", dataVersion: 4440, dataset: "pc/1.21.8" }, { id: "1.21.7", dataVersion: 4438, dataset: "pc/1.21.6" }, { id: "1.21.6", dataVersion: 4435, dataset: "pc/1.21.6" }, { id: "1.21.5", dataVersion: 4325, dataset: "pc/1.21.5" }, { id: "1.21.4", dataVersion: 4189, dataset: "pc/1.21.4" }, { id: "1.21.3", dataVersion: 4082, dataset: "pc/1.21.3~released" }, { id: "1.21.2", dataVersion: 4080, dataset: "pc/1.21.1~released" }, { id: "1.21.1", dataVersion: 3955, dataset: "pc/1.21.1" }, { id: "1.21", dataVersion: 3953, dataset: "pc/1.21.1" }, { id: "1.20.6", dataVersion: 3839, dataset: "pc/1.20.5~released" }, { id: "1.20.5", dataVersion: 3837, dataset: "pc/1.20.5~released" }, { id: "1.20.4", dataVersion: 3700, dataset: "pc/1.20.4~released" }, { id: "1.20.3", dataVersion: 3698, dataset: "pc/1.20.3~released" }, { id: "1.20.2", dataVersion: 3578, dataset: "pc/1.20.2" }, { id: "1.20.1", dataVersion: 3465, dataset: "pc/1.20" }, { id: "1.20", dataVersion: 3463, dataset: "pc/1.20" }, { id: "1.19.4", dataVersion: 3337, dataset: "pc/1.19.4~released" }, { id: "1.19.3", dataVersion: 3218, dataset: "pc/1.19.3~released" }, { id: "1.19.2", dataVersion: 3120, dataset: "pc/1.19.2" }, { id: "1.19.1", dataVersion: 3117, dataset: "pc/1.19" }, { id: "1.19", dataVersion: 3105, dataset: "pc/1.19" }, { id: "1.18.2", dataVersion: 2975, dataset: "pc/1.18" }, { id: "1.18.1", dataVersion: 2865, dataset: "pc/1.18" }, { id: "1.18", dataVersion: 2860, dataset: "pc/1.18" }, { id: "1.17.1", dataVersion: 2730, dataset: "pc/1.17" }, { id: "1.17", dataVersion: 2724, dataset: "pc/1.17" }, { id: "1.16.5", dataVersion: 2586, dataset: "pc/1.16.2" }, { id: "1.16.4", dataVersion: 2584, dataset: "pc/1.16.2" }, { id: "1.16.3", dataVersion: 2580, dataset: "pc/1.16.2" }, { id: "1.16.2", dataVersion: 2578, dataset: "pc/1.16.2" }, { id: "1.16.1", dataVersion: 2567, dataset: "pc/1.16.1" }, { id: "1.16", dataVersion: 2566, dataset: "pc/1.16.1" }, { id: "1.15.2", dataVersion: 2230, dataset: "pc/1.15.2" }, { id: "1.15.1", dataVersion: 2227, dataset: "pc/1.15.2" }, { id: "1.15", dataVersion: 2225, dataset: "pc/1.15.2" }, { id: "1.14.4", dataVersion: 1976, dataset: "pc/1.14.4" }, { id: "1.14.3", dataVersion: 1968, dataset: "pc/1.14.4" }, { id: "1.14.2", dataVersion: 1963, dataset: "pc/1.14.4" }, { id: "1.14.1", dataVersion: 1957, dataset: "pc/1.14.4" }, { id: "1.14", dataVersion: 1952, dataset: "pc/1.14.4" }, { id: "1.13.2", dataVersion: 1631, dataset: "pc/1.13.2" }, { id: "1.13.1", dataVersion: 1628, dataset: "pc/1.13" }, { id: "1.13", dataVersion: 1519, dataset: "pc/1.13" }, { id: "1.12.2", dataVersion: 1343, dataset: "pc/1.12" }, { id: "1.12.1", dataVersion: 1241, dataset: "pc/1.12" }, { id: "1.12", dataVersion: 1139, dataset: "pc/1.12" }, { id: "1.11.2", dataVersion: 922, dataset: "pc/1.11" }, { id: "1.11.1", dataVersion: 921, dataset: "pc/1.11" }, { id: "1.11", dataVersion: 819, dataset: "pc/1.11" }, { id: "1.10.2", dataVersion: 512, dataset: "pc/1.10" }, { id: "1.10.1", dataVersion: 511, dataset: "pc/1.10" }, { id: "1.10", dataVersion: 510, dataset: "pc/1.10" }, { id: "1.9.4", dataVersion: 184, dataset: "pc/1.9" }, { id: "1.9.3", dataVersion: 183, dataset: "pc/1.9" }, { id: "1.9.2", dataVersion: 176, dataset: "pc/1.9" }, { id: "1.9.1", dataVersion: 175, dataset: "pc/1.9" }, { id: "1.9", dataVersion: 169, dataset: "pc/1.9" }, { id: "1.8.9", dataVersion: 95, dataset: "pc/1.8" }, { id: "1.8.8", dataVersion: 94, dataset: "pc/1.8" }, { id: "1.8.7", dataVersion: 93, dataset: "pc/1.8" }, { id: "1.8.6", dataVersion: 92, dataset: "pc/1.8" }, { id: "1.8.5", dataVersion: 91, dataset: "pc/1.8" }, { id: "1.8.4", dataVersion: 90, dataset: "pc/1.8" }, { id: "1.8.3", dataVersion: 89, dataset: "pc/1.8" }, { id: "1.8.2", dataVersion: 88, dataset: "pc/1.8" }, { id: "1.8.1", dataVersion: 80, dataset: "pc/1.8" }, { id: "1.8", dataVersion: 74, dataset: "pc/1.8" }], names: ["acacia_button", "acacia_door", "acacia_fence", "acacia_fence_gate", "acacia_hanging_sign", "acacia_leaves", "acacia_log", "acacia_planks", "acacia_pressure_plate", "acacia_sapling", "acacia_shelf", "acacia_sign", "acacia_slab", "acacia_stairs", "acacia_trapdoor", "acacia_wall_hanging_sign", "acacia_wall_sign", "acacia_wood", "activator_rail", "air", "allium", "amethyst_block", "amethyst_cluster", "ancient_debris", "andesite", "andesite_slab", "andesite_stairs", "andesite_wall", "anvil", "attached_melon_stem", "attached_pumpkin_stem", "azalea", "azalea_leaves", "azure_bluet", "bamboo", "bamboo_block", "bamboo_button", "bamboo_door", "bamboo_fence", "bamboo_fence_gate", "bamboo_hanging_sign", "bamboo_mosaic", "bamboo_mosaic_slab", "bamboo_mosaic_stairs", "bamboo_planks", "bamboo_pressure_plate", "bamboo_sapling", "bamboo_shelf", "bamboo_sign", "bamboo_slab", "bamboo_stairs", "bamboo_trapdoor", "bamboo_wall_hanging_sign", "bamboo_wall_sign", "barrel", "barrier", "basalt", "beacon", "bedrock", "bee_nest", "beehive", "beetroots", "bell", "big_dripleaf", "big_dripleaf_stem", "birch_button", "birch_door", "birch_fence", "birch_fence_gate", "birch_hanging_sign", "birch_leaves", "birch_log", "birch_planks", "birch_pressure_plate", "birch_sapling", "birch_shelf", "birch_sign", "birch_slab", "birch_stairs", "birch_trapdoor", "birch_wall_hanging_sign", "birch_wall_sign", "birch_wood", "black_banner", "black_bed", "black_candle", "black_candle_cake", "black_carpet", "black_concrete", "black_concrete_powder", "black_glazed_terracotta", "black_shulker_box", "black_stained_glass", "black_stained_glass_pane", "black_terracotta", "black_wall_banner", "black_wool", "blackstone", "blackstone_slab", "blackstone_stairs", "blackstone_wall", "blast_furnace", "blue_banner", "blue_bed", "blue_candle", "blue_candle_cake", "blue_carpet", "blue_concrete", "blue_concrete_powder", "blue_glazed_terracotta", "blue_ice", "blue_orchid", "blue_shulker_box", "blue_stained_glass", "blue_stained_glass_pane", "blue_terracotta", "blue_wall_banner", "blue_wool", "bone_block", "bookshelf", "brain_coral", "brain_coral_block", "brain_coral_fan", "brain_coral_wall_fan", "brewing_stand", "brick_slab", "brick_stairs", "brick_wall", "bricks", "brown_banner", "brown_bed", "brown_candle", "brown_candle_cake", "brown_carpet", "brown_concrete", "brown_concrete_powder", "brown_glazed_terracotta", "brown_mushroom", "brown_mushroom_block", "brown_shulker_box", "brown_stained_glass", "brown_stained_glass_pane", "brown_terracotta", "brown_wall_banner", "brown_wool", "bubble_column", "bubble_coral", "bubble_coral_block", "bubble_coral_fan", "bubble_coral_wall_fan", "budding_amethyst", "bush", "cactus", "cactus_flower", "cake", "calcite", "calibrated_sculk_sensor", "campfire", "candle", "candle_cake", "carrots", "cartography_table", "carved_pumpkin", "cauldron", "cave_air", "cave_vines", "cave_vines_plant", "chain", "chain_command_block", "cherry_button", "cherry_door", "cherry_fence", "cherry_fence_gate", "cherry_hanging_sign", "cherry_leaves", "cherry_log", "cherry_planks", "cherry_pressure_plate", "cherry_sapling", "cherry_shelf", "cherry_sign", "cherry_slab", "cherry_stairs", "cherry_trapdoor", "cherry_wall_hanging_sign", "cherry_wall_sign", "cherry_wood", "chest", "chipped_anvil", "chiseled_bookshelf", "chiseled_copper", "chiseled_deepslate", "chiseled_nether_bricks", "chiseled_polished_blackstone", "chiseled_quartz_block", "chiseled_red_sandstone", "chiseled_resin_bricks", "chiseled_sandstone", "chiseled_stone_bricks", "chiseled_tuff", "chiseled_tuff_bricks", "chorus_flower", "chorus_plant", "clay", "closed_eyeblossom", "coal_block", "coal_ore", "coarse_dirt", "cobbled_deepslate", "cobbled_deepslate_slab", "cobbled_deepslate_stairs", "cobbled_deepslate_wall", "cobblestone", "cobblestone_slab", "cobblestone_stairs", "cobblestone_wall", "cobweb", "cocoa", "command_block", "comparator", "composter", "conduit", "copper_bars", "copper_block", "copper_bulb", "copper_chain", "copper_chest", "copper_door", "copper_golem_statue", "copper_grate", "copper_lantern", "copper_ore", "copper_torch", "copper_trapdoor", "copper_wall_torch", "cornflower", "cracked_deepslate_bricks", "cracked_deepslate_tiles", "cracked_nether_bricks", "cracked_polished_blackstone_bricks", "cracked_stone_bricks", "crafter", "crafting_table", "creaking_heart", "creeper_head", "creeper_wall_head", "crimson_button", "crimson_door", "crimson_fence", "crimson_fence_gate", "crimson_fungus", "crimson_hanging_sign", "crimson_hyphae", "crimson_nylium", "crimson_planks", "crimson_pressure_plate", "crimson_roots", "crimson_shelf", "crimson_sign", "crimson_slab", "crimson_stairs", "crimson_stem", "crimson_trapdoor", "crimson_wall_hanging_sign", "crimson_wall_sign", "crying_obsidian", "cut_copper", "cut_copper_slab", "cut_copper_stairs", "cut_red_sandstone", "cut_red_sandstone_slab", "cut_sandstone", "cut_sandstone_slab", "cyan_banner", "cyan_bed", "cyan_candle", "cyan_candle_cake", "cyan_carpet", "cyan_concrete", "cyan_concrete_powder", "cyan_glazed_terracotta", "cyan_shulker_box", "cyan_stained_glass", "cyan_stained_glass_pane", "cyan_terracotta", "cyan_wall_banner", "cyan_wool", "damaged_anvil", "dandelion", "dark_oak_button", "dark_oak_door", "dark_oak_fence", "dark_oak_fence_gate", "dark_oak_hanging_sign", "dark_oak_leaves", "dark_oak_log", "dark_oak_planks", "dark_oak_pressure_plate", "dark_oak_sapling", "dark_oak_shelf", "dark_oak_sign", "dark_oak_slab", "dark_oak_stairs", "dark_oak_trapdoor", "dark_oak_wall_hanging_sign", "dark_oak_wall_sign", "dark_oak_wood", "dark_prismarine", "dark_prismarine_slab", "dark_prismarine_stairs", "daylight_detector", "dead_brain_coral", "dead_brain_coral_block", "dead_brain_coral_fan", "dead_brain_coral_wall_fan", "dead_bubble_coral", "dead_bubble_coral_block", "dead_bubble_coral_fan", "dead_bubble_coral_wall_fan", "dead_bush", "dead_fire_coral", "dead_fire_coral_block", "dead_fire_coral_fan", "dead_fire_coral_wall_fan", "dead_horn_coral", "dead_horn_coral_block", "dead_horn_coral_fan", "dead_horn_coral_wall_fan", "dead_tube_coral", "dead_tube_coral_block", "dead_tube_coral_fan", "dead_tube_coral_wall_fan", "decorated_pot", "deepslate", "deepslate_brick_slab", "deepslate_brick_stairs", "deepslate_brick_wall", "deepslate_bricks", "deepslate_coal_ore", "deepslate_copper_ore", "deepslate_diamond_ore", "deepslate_emerald_ore", "deepslate_gold_ore", "deepslate_iron_ore", "deepslate_lapis_ore", "deepslate_redstone_ore", "deepslate_tile_slab", "deepslate_tile_stairs", "deepslate_tile_wall", "deepslate_tiles", "detector_rail", "diamond_block", "diamond_ore", "diorite", "diorite_slab", "diorite_stairs", "diorite_wall", "dirt", "dirt_path", "dispenser", "dragon_egg", "dragon_head", "dragon_wall_head", "dried_ghast", "dried_kelp_block", "dripstone_block", "dropper", "emerald_block", "emerald_ore", "enchanting_table", "end_gateway", "end_portal", "end_portal_frame", "end_rod", "end_stone", "end_stone_brick_slab", "end_stone_brick_stairs", "end_stone_brick_wall", "end_stone_bricks", "ender_chest", "exposed_chiseled_copper", "exposed_copper", "exposed_copper_bars", "exposed_copper_bulb", "exposed_copper_chain", "exposed_copper_chest", "exposed_copper_door", "exposed_copper_golem_statue", "exposed_copper_grate", "exposed_copper_lantern", "exposed_copper_trapdoor", "exposed_cut_copper", "exposed_cut_copper_slab", "exposed_cut_copper_stairs", "exposed_lightning_rod", "farmland", "fern", "fire", "fire_coral", "fire_coral_block", "fire_coral_fan", "fire_coral_wall_fan", "firefly_bush", "fletching_table", "flower_pot", "flowering_azalea", "flowering_azalea_leaves", "frogspawn", "frosted_ice", "furnace", "gilded_blackstone", "glass", "glass_pane", "glow_lichen", "glowstone", "gold_block", "gold_ore", "golden_dandelion", "granite", "granite_slab", "granite_stairs", "granite_wall", "grass", "grass_block", "grass_path", "gravel", "gray_banner", "gray_bed", "gray_candle", "gray_candle_cake", "gray_carpet", "gray_concrete", "gray_concrete_powder", "gray_glazed_terracotta", "gray_shulker_box", "gray_stained_glass", "gray_stained_glass_pane", "gray_terracotta", "gray_wall_banner", "gray_wool", "green_banner", "green_bed", "green_candle", "green_candle_cake", "green_carpet", "green_concrete", "green_concrete_powder", "green_glazed_terracotta", "green_shulker_box", "green_stained_glass", "green_stained_glass_pane", "green_terracotta", "green_wall_banner", "green_wool", "grindstone", "hanging_roots", "hay_block", "heavy_core", "heavy_weighted_pressure_plate", "honey_block", "honeycomb_block", "hopper", "horn_coral", "horn_coral_block", "horn_coral_fan", "horn_coral_wall_fan", "ice", "infested_chiseled_stone_bricks", "infested_cobblestone", "infested_cracked_stone_bricks", "infested_deepslate", "infested_mossy_stone_bricks", "infested_stone", "infested_stone_bricks", "iron_bars", "iron_block", "iron_chain", "iron_door", "iron_ore", "iron_trapdoor", "jack_o_lantern", "jigsaw", "jukebox", "jungle_button", "jungle_door", "jungle_fence", "jungle_fence_gate", "jungle_hanging_sign", "jungle_leaves", "jungle_log", "jungle_planks", "jungle_pressure_plate", "jungle_sapling", "jungle_shelf", "jungle_sign", "jungle_slab", "jungle_stairs", "jungle_trapdoor", "jungle_wall_hanging_sign", "jungle_wall_sign", "jungle_wood", "kelp", "kelp_plant", "ladder", "lantern", "lapis_block", "lapis_ore", "large_amethyst_bud", "large_fern", "lava", "lava_cauldron", "leaf_litter", "lectern", "lever", "light", "light_blue_banner", "light_blue_bed", "light_blue_candle", "light_blue_candle_cake", "light_blue_carpet", "light_blue_concrete", "light_blue_concrete_powder", "light_blue_glazed_terracotta", "light_blue_shulker_box", "light_blue_stained_glass", "light_blue_stained_glass_pane", "light_blue_terracotta", "light_blue_wall_banner", "light_blue_wool", "light_gray_banner", "light_gray_bed", "light_gray_candle", "light_gray_candle_cake", "light_gray_carpet", "light_gray_concrete", "light_gray_concrete_powder", "light_gray_glazed_terracotta", "light_gray_shulker_box", "light_gray_stained_glass", "light_gray_stained_glass_pane", "light_gray_terracotta", "light_gray_wall_banner", "light_gray_wool", "light_weighted_pressure_plate", "lightning_rod", "lilac", "lily_of_the_valley", "lily_pad", "lime_banner", "lime_bed", "lime_candle", "lime_candle_cake", "lime_carpet", "lime_concrete", "lime_concrete_powder", "lime_glazed_terracotta", "lime_shulker_box", "lime_stained_glass", "lime_stained_glass_pane", "lime_terracotta", "lime_wall_banner", "lime_wool", "lodestone", "loom", "magenta_banner", "magenta_bed", "magenta_candle", "magenta_candle_cake", "magenta_carpet", "magenta_concrete", "magenta_concrete_powder", "magenta_glazed_terracotta", "magenta_shulker_box", "magenta_stained_glass", "magenta_stained_glass_pane", "magenta_terracotta", "magenta_wall_banner", "magenta_wool", "magma_block", "mangrove_button", "mangrove_door", "mangrove_fence", "mangrove_fence_gate", "mangrove_hanging_sign", "mangrove_leaves", "mangrove_log", "mangrove_planks", "mangrove_pressure_plate", "mangrove_propagule", "mangrove_roots", "mangrove_shelf", "mangrove_sign", "mangrove_slab", "mangrove_stairs", "mangrove_trapdoor", "mangrove_wall_hanging_sign", "mangrove_wall_sign", "mangrove_wood", "medium_amethyst_bud", "melon", "melon_stem", "moss_block", "moss_carpet", "mossy_cobblestone", "mossy_cobblestone_slab", "mossy_cobblestone_stairs", "mossy_cobblestone_wall", "mossy_stone_brick_slab", "mossy_stone_brick_stairs", "mossy_stone_brick_wall", "mossy_stone_bricks", "moving_piston", "mud", "mud_brick_slab", "mud_brick_stairs", "mud_brick_wall", "mud_bricks", "muddy_mangrove_roots", "mushroom_stem", "mycelium", "nether_brick_fence", "nether_brick_slab", "nether_brick_stairs", "nether_brick_wall", "nether_bricks", "nether_gold_ore", "nether_portal", "nether_quartz_ore", "nether_sprouts", "nether_wart", "nether_wart_block", "netherite_block", "netherrack", "note_block", "oak_button", "oak_door", "oak_fence", "oak_fence_gate", "oak_hanging_sign", "oak_leaves", "oak_log", "oak_planks", "oak_pressure_plate", "oak_sapling", "oak_shelf", "oak_sign", "oak_slab", "oak_stairs", "oak_trapdoor", "oak_wall_hanging_sign", "oak_wall_sign", "oak_wood", "observer", "obsidian", "ochre_froglight", "open_eyeblossom", "orange_banner", "orange_bed", "orange_candle", "orange_candle_cake", "orange_carpet", "orange_concrete", "orange_concrete_powder", "orange_glazed_terracotta", "orange_shulker_box", "orange_stained_glass", "orange_stained_glass_pane", "orange_terracotta", "orange_tulip", "orange_wall_banner", "orange_wool", "oxeye_daisy", "oxidized_chiseled_copper", "oxidized_copper", "oxidized_copper_bars", "oxidized_copper_bulb", "oxidized_copper_chain", "oxidized_copper_chest", "oxidized_copper_door", "oxidized_copper_golem_statue", "oxidized_copper_grate", "oxidized_copper_lantern", "oxidized_copper_trapdoor", "oxidized_cut_copper", "oxidized_cut_copper_slab", "oxidized_cut_copper_stairs", "oxidized_lightning_rod", "packed_ice", "packed_mud", "pale_hanging_moss", "pale_moss_block", "pale_moss_carpet", "pale_oak_button", "pale_oak_door", "pale_oak_fence", "pale_oak_fence_gate", "pale_oak_hanging_sign", "pale_oak_leaves", "pale_oak_log", "pale_oak_planks", "pale_oak_pressure_plate", "pale_oak_sapling", "pale_oak_shelf", "pale_oak_sign", "pale_oak_slab", "pale_oak_stairs", "pale_oak_trapdoor", "pale_oak_wall_hanging_sign", "pale_oak_wall_sign", "pale_oak_wood", "pearlescent_froglight", "peony", "petrified_oak_slab", "piglin_head", "piglin_wall_head", "pink_banner", "pink_bed", "pink_candle", "pink_candle_cake", "pink_carpet", "pink_concrete", "pink_concrete_powder", "pink_glazed_terracotta", "pink_petals", "pink_shulker_box", "pink_stained_glass", "pink_stained_glass_pane", "pink_terracotta", "pink_tulip", "pink_wall_banner", "pink_wool", "piston", "piston_head", "pitcher_crop", "pitcher_plant", "player_head", "player_wall_head", "podzol", "pointed_dripstone", "polished_andesite", "polished_andesite_slab", "polished_andesite_stairs", "polished_basalt", "polished_blackstone", "polished_blackstone_brick_slab", "polished_blackstone_brick_stairs", "polished_blackstone_brick_wall", "polished_blackstone_bricks", "polished_blackstone_button", "polished_blackstone_pressure_plate", "polished_blackstone_slab", "polished_blackstone_stairs", "polished_blackstone_wall", "polished_deepslate", "polished_deepslate_slab", "polished_deepslate_stairs", "polished_deepslate_wall", "polished_diorite", "polished_diorite_slab", "polished_diorite_stairs", "polished_granite", "polished_granite_slab", "polished_granite_stairs", "polished_tuff", "polished_tuff_slab", "polished_tuff_stairs", "polished_tuff_wall", "poppy", "potatoes", "potted_acacia_sapling", "potted_allium", "potted_azalea_bush", "potted_azure_bluet", "potted_bamboo", "potted_birch_sapling", "potted_blue_orchid", "potted_brown_mushroom", "potted_cactus", "potted_cherry_sapling", "potted_closed_eyeblossom", "potted_cornflower", "potted_crimson_fungus", "potted_crimson_roots", "potted_dandelion", "potted_dark_oak_sapling", "potted_dead_bush", "potted_fern", "potted_flowering_azalea_bush", "potted_golden_dandelion", "potted_jungle_sapling", "potted_lily_of_the_valley", "potted_mangrove_propagule", "potted_oak_sapling", "potted_open_eyeblossom", "potted_orange_tulip", "potted_oxeye_daisy", "potted_pale_oak_sapling", "potted_pink_tulip", "potted_poppy", "potted_red_mushroom", "potted_red_tulip", "potted_spruce_sapling", "potted_torchflower", "potted_warped_fungus", "potted_warped_roots", "potted_white_tulip", "potted_wither_rose", "powder_snow", "powder_snow_cauldron", "powered_rail", "prismarine", "prismarine_brick_slab", "prismarine_brick_stairs", "prismarine_bricks", "prismarine_slab", "prismarine_stairs", "prismarine_wall", "pumpkin", "pumpkin_stem", "purple_banner", "purple_bed", "purple_candle", "purple_candle_cake", "purple_carpet", "purple_concrete", "purple_concrete_powder", "purple_glazed_terracotta", "purple_shulker_box", "purple_stained_glass", "purple_stained_glass_pane", "purple_terracotta", "purple_wall_banner", "purple_wool", "purpur_block", "purpur_pillar", "purpur_slab", "purpur_stairs", "quartz_block", "quartz_bricks", "quartz_pillar", "quartz_slab", "quartz_stairs", "rail", "raw_copper_block", "raw_gold_block", "raw_iron_block", "red_banner", "red_bed", "red_candle", "red_candle_cake", "red_carpet", "red_concrete", "red_concrete_powder", "red_glazed_terracotta", "red_mushroom", "red_mushroom_block", "red_nether_brick_slab", "red_nether_brick_stairs", "red_nether_brick_wall", "red_nether_bricks", "red_sand", "red_sandstone", "red_sandstone_slab", "red_sandstone_stairs", "red_sandstone_wall", "red_shulker_box", "red_stained_glass", "red_stained_glass_pane", "red_terracotta", "red_tulip", "red_wall_banner", "red_wool", "redstone_block", "redstone_lamp", "redstone_ore", "redstone_torch", "redstone_wall_torch", "redstone_wire", "reinforced_deepslate", "repeater", "repeating_command_block", "resin_block", "resin_brick_slab", "resin_brick_stairs", "resin_brick_wall", "resin_bricks", "resin_clump", "respawn_anchor", "rooted_dirt", "rose_bush", "sand", "sandstone", "sandstone_slab", "sandstone_stairs", "sandstone_wall", "scaffolding", "sculk", "sculk_catalyst", "sculk_sensor", "sculk_shrieker", "sculk_vein", "sea_lantern", "sea_pickle", "seagrass", "short_dry_grass", "short_grass", "shroomlight", "shulker_box", "sign", "skeleton_skull", "skeleton_wall_skull", "slime_block", "small_amethyst_bud", "small_dripleaf", "smithing_table", "smoker", "smooth_basalt", "smooth_quartz", "smooth_quartz_slab", "smooth_quartz_stairs", "smooth_red_sandstone", "smooth_red_sandstone_slab", "smooth_red_sandstone_stairs", "smooth_sandstone", "smooth_sandstone_slab", "smooth_sandstone_stairs", "smooth_stone", "smooth_stone_slab", "sniffer_egg", "snow", "snow_block", "soul_campfire", "soul_fire", "soul_lantern", "soul_sand", "soul_soil", "soul_torch", "soul_wall_torch", "spawner", "sponge", "spore_blossom", "spruce_button", "spruce_door", "spruce_fence", "spruce_fence_gate", "spruce_hanging_sign", "spruce_leaves", "spruce_log", "spruce_planks", "spruce_pressure_plate", "spruce_sapling", "spruce_shelf", "spruce_sign", "spruce_slab", "spruce_stairs", "spruce_trapdoor", "spruce_wall_hanging_sign", "spruce_wall_sign", "spruce_wood", "sticky_piston", "stone", "stone_brick_slab", "stone_brick_stairs", "stone_brick_wall", "stone_bricks", "stone_button", "stone_pressure_plate", "stone_slab", "stone_stairs", "stonecutter", "stripped_acacia_log", "stripped_acacia_wood", "stripped_bamboo_block", "stripped_birch_log", "stripped_birch_wood", "stripped_cherry_log", "stripped_cherry_wood", "stripped_crimson_hyphae", "stripped_crimson_stem", "stripped_dark_oak_log", "stripped_dark_oak_wood", "stripped_jungle_log", "stripped_jungle_wood", "stripped_mangrove_log", "stripped_mangrove_wood", "stripped_oak_log", "stripped_oak_wood", "stripped_pale_oak_log", "stripped_pale_oak_wood", "stripped_spruce_log", "stripped_spruce_wood", "stripped_warped_hyphae", "stripped_warped_stem", "structure_block", "structure_void", "sugar_cane", "sunflower", "suspicious_gravel", "suspicious_sand", "sweet_berry_bush", "tall_dry_grass", "tall_grass", "tall_seagrass", "target", "terracotta", "test_block", "test_instance_block", "tinted_glass", "tnt", "torch", "torchflower", "torchflower_crop", "trapped_chest", "trial_spawner", "tripwire", "tripwire_hook", "tube_coral", "tube_coral_block", "tube_coral_fan", "tube_coral_wall_fan", "tuff", "tuff_brick_slab", "tuff_brick_stairs", "tuff_brick_wall", "tuff_bricks", "tuff_slab", "tuff_stairs", "tuff_wall", "turtle_egg", "twisting_vines", "twisting_vines_plant", "vault", "verdant_froglight", "vine", "void_air", "wall_sign", "wall_torch", "warped_button", "warped_door", "warped_fence", "warped_fence_gate", "warped_fungus", "warped_hanging_sign", "warped_hyphae", "warped_nylium", "warped_planks", "warped_pressure_plate", "warped_roots", "warped_shelf", "warped_sign", "warped_slab", "warped_stairs", "warped_stem", "warped_trapdoor", "warped_wall_hanging_sign", "warped_wall_sign", "warped_wart_block", "water", "water_cauldron", "waxed_chiseled_copper", "waxed_copper_bars", "waxed_copper_block", "waxed_copper_bulb", "waxed_copper_chain", "waxed_copper_chest", "waxed_copper_door", "waxed_copper_golem_statue", "waxed_copper_grate", "waxed_copper_lantern", "waxed_copper_trapdoor", "waxed_cut_copper", "waxed_cut_copper_slab", "waxed_cut_copper_stairs", "waxed_exposed_chiseled_copper", "waxed_exposed_copper", "waxed_exposed_copper_bars", "waxed_exposed_copper_bulb", "waxed_exposed_copper_chain", "waxed_exposed_copper_chest", "waxed_exposed_copper_door", "waxed_exposed_copper_golem_statue", "waxed_exposed_copper_grate", "waxed_exposed_copper_lantern", "waxed_exposed_copper_trapdoor", "waxed_exposed_cut_copper", "waxed_exposed_cut_copper_slab", "waxed_exposed_cut_copper_stairs", "waxed_exposed_lightning_rod", "waxed_lightning_rod", "waxed_oxidized_chiseled_copper", "waxed_oxidized_copper", "waxed_oxidized_copper_bars", "waxed_oxidized_copper_bulb", "waxed_oxidized_copper_chain", "waxed_oxidized_copper_chest", "waxed_oxidized_copper_door", "waxed_oxidized_copper_golem_statue", "waxed_oxidized_copper_grate", "waxed_oxidized_copper_lantern", "waxed_oxidized_copper_trapdoor", "waxed_oxidized_cut_copper", "waxed_oxidized_cut_copper_slab", "waxed_oxidized_cut_copper_stairs", "waxed_oxidized_lightning_rod", "waxed_weathered_chiseled_copper", "waxed_weathered_copper", "waxed_weathered_copper_bars", "waxed_weathered_copper_bulb", "waxed_weathered_copper_chain", "waxed_weathered_copper_chest", "waxed_weathered_copper_door", "waxed_weathered_copper_golem_statue", "waxed_weathered_copper_grate", "waxed_weathered_copper_lantern", "waxed_weathered_copper_trapdoor", "waxed_weathered_cut_copper", "waxed_weathered_cut_copper_slab", "waxed_weathered_cut_copper_stairs", "waxed_weathered_lightning_rod", "weathered_chiseled_copper", "weathered_copper", "weathered_copper_bars", "weathered_copper_bulb", "weathered_copper_chain", "weathered_copper_chest", "weathered_copper_door", "weathered_copper_golem_statue", "weathered_copper_grate", "weathered_copper_lantern", "weathered_copper_trapdoor", "weathered_cut_copper", "weathered_cut_copper_slab", "weathered_cut_copper_stairs", "weathered_lightning_rod", "weeping_vines", "weeping_vines_plant", "wet_sponge", "wheat", "white_banner", "white_bed", "white_candle", "white_candle_cake", "white_carpet", "white_concrete", "white_concrete_powder", "white_glazed_terracotta", "white_shulker_box", "white_stained_glass", "white_stained_glass_pane", "white_terracotta", "white_tulip", "white_wall_banner", "white_wool", "wildflowers", "wither_rose", "wither_skeleton_skull", "wither_skeleton_wall_skull", "yellow_banner", "yellow_bed", "yellow_candle", "yellow_candle_cake", "yellow_carpet", "yellow_concrete", "yellow_concrete_powder", "yellow_glazed_terracotta", "yellow_shulker_box", "yellow_stained_glass", "yellow_stained_glass_pane", "yellow_terracotta", "yellow_wall_banner", "yellow_wool", "zombie_head", "zombie_wall_head"], datasets: { "pc/26.1": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 10, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 417, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 10, 19, 47, 19, 75, 19, 179, 19, 257, 19, 299, 19, 493, 19, 590, 19, 644, 19, 702, 19, 951, 19, 1048, 19, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 29, 952, 29, 76, 29, 11, 29, 180, 29, 494, 29, 300, 29, 703, 29, 591, 29, 48, 29, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 33, 945, 33, 69, 33, 4, 33, 173, 33, 487, 33, 293, 33, 696, 33, 251, 33, 1042, 33, 583, 33, 40, 33, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 232, 0, 234, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 222, 42, 382, 42, 1121, 42, 674, 42, 1060, 42, 1075, 42, 1106, 42, 1091, 42, 476, 48, 225, 48, 384, 48, 1123, 48, 676, 48, 1063, 48, 1077, 48, 1108, 48, 1093, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 788, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 69, 656, 69, 564, 69, 515, 69, 1157, 69, 548, 69, 715, 69, 426, 69, 529, 69, 273, 69, 819, 69, 102, 69, 129, 69, 440, 69, 846, 69, 83, 69, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 363, 79, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 230, 90, 389, 90, 1128, 90, 681, 90, 1068, 90, 1082, 90, 1113, 90, 1098, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 29, 1049, 29, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 226, 24, 385, 24, 1124, 24, 677, 24, 1064, 24, 1078, 24, 1109, 24, 1094, 24, 228, 105, 387, 105, 1126, 105, 679, 105, 1066, 105, 1080, 105, 1111, 105, 1096, 105, 544, 106, 394, 106, 1133, 106, 686, 106, 1088, 106, 1087, 106, 1118, 106, 1103, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.11": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 10, 19, 47, 19, 75, 19, 179, 19, 257, 19, 299, 19, 493, 19, 590, 19, 644, 19, 702, 19, 951, 19, 1048, 19, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 232, 0, 234, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 222, 42, 382, 42, 1121, 42, 674, 42, 1060, 42, 1075, 42, 1106, 42, 1091, 42, 476, 48, 225, 48, 384, 48, 1123, 48, 676, 48, 1063, 48, 1077, 48, 1108, 48, 1093, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 363, 79, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 230, 90, 389, 90, 1128, 90, 681, 90, 1068, 90, 1082, 90, 1113, 90, 1098, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 226, 24, 385, 24, 1124, 24, 677, 24, 1064, 24, 1078, 24, 1109, 24, 1094, 24, 228, 105, 387, 105, 1126, 105, 679, 105, 1066, 105, 1080, 105, 1111, 105, 1096, 105, 544, 106, 394, 106, 1133, 106, 686, 106, 1088, 106, 1087, 106, 1118, 106, 1103, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.9": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 10, 19, 47, 19, 75, 19, 179, 19, 257, 19, 299, 19, 493, 19, 590, 19, 644, 19, 702, 19, 951, 19, 1048, 19, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 232, 0, 234, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 222, 42, 382, 42, 1121, 42, 674, 42, 1060, 42, 1075, 42, 1106, 42, 1091, 42, 476, 48, 225, 48, 384, 48, 1123, 48, 676, 48, 1063, 48, 1077, 48, 1108, 48, 1093, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 363, 79, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 230, 90, 389, 90, 1128, 90, 681, 90, 1068, 90, 1082, 90, 1113, 90, 1098, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 226, 24, 385, 24, 1124, 24, 677, 24, 1064, 24, 1078, 24, 1109, 24, 1094, 24, 228, 105, 387, 105, 1126, 105, 679, 105, 1066, 105, 1080, 105, 1111, 105, 1096, 105, 544, 106, 394, 106, 1133, 106, 686, 106, 1088, 106, 1087, 106, 1118, 106, 1103, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.8": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 363, 79, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.6": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 363, 79, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.5": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 151, 0, 904, 0, 1e3, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 22, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 153, 0, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 1005, 94, 1006, 0, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 1153, 110, 511, 111, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0, 402, 0] }, "pc/1.21.4": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 709, 2, 699, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 701, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 698, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 987, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 988, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 697, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 243, 124, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 703, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 708, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 696, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 707, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 700, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 706, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 886, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 881, 0, 885, 0, 883, 23, 882, 52, 884, 53, 196, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 796, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 692, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 705, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 704, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 695, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 694, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 693, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7, 690, 0, 691, 118, 689, 119, 655, 0, 204, 0, 793, 0, 779, 0] }, "pc/1.21.1": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7] }, "pc/1.20.2": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114] }, "pc/1.20": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 713, 123, 714, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114] }, "pc/1.19.2": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 586, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 585, 2, 589, 7, 617, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 983, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 591, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 596, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 587, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 594, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 579, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 593, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 592, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 582, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 581, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 580, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0] }, "pc/1.19": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 586, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 585, 2, 589, 7, 617, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 983, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 591, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 596, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 587, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 594, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 579, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 593, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 592, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 582, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 581, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 580, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0] }, "pc/1.18": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 32, 129, 406, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0] }, "pc/1.17": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 32, 129, 406, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0] }, "pc/1.16.2": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 131, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 133, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0] }, "pc/1.16.1": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 131, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 7, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 134, 933, 134, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 133, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0] }, "pc/1.15.2": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 131, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 135, 606, 135, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 135, 816, 135, 864, 135, 609, 135, 421, 135, 963, 135, 623, 135, 27, 135, 858, 135, 894, 135, 377, 135, 356, 135, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 134, 157, 91, 999, 54, 993, 133, 481, 70, 220, 95, 59, 96, 60, 96, 459, 0, 460, 0] }, "pc/1.14.4": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 128, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 635, 30, 503, 31, 842, 131, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 964, 0, 610, 0, 240, 0, 198, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 135, 606, 135, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 135, 816, 135, 864, 135, 609, 135, 421, 135, 963, 135, 623, 135, 27, 135, 858, 135, 894, 135, 377, 135, 356, 135, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 136, 504, 134, 157, 91, 999, 54, 993, 133, 481, 70, 220, 95] }, "pc/1.13.2": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 137, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 908, 121, 635, 30, 503, 31, 842, 131, 214, 23, 1035, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 964, 0, 610, 0, 240, 0, 198, 0, 138, 47, 855, 47, 618, 47, 474, 42, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 135, 606, 135, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 910, 20, 909, 123, 1156, 20, 1155, 123, 1172, 20, 1171, 123, 736, 20, 735, 123, 245, 20, 244, 123, 362, 20, 361, 123, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 892, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 902, 82, 110, 0, 221, 80, 1034, 0, 164, 0, 145, 84, 993, 133] }, "pc/1.13": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 478, 0, 206, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 639, 129, 946, 129, 70, 129, 488, 129, 5, 129, 294, 129, 939, 0, 1136, 0, 411, 0, 506, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 137, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 130, 350, 130, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 0, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 908, 121, 635, 30, 503, 31, 842, 131, 214, 23, 1035, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 874, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 964, 0, 610, 0, 240, 0, 198, 0, 138, 47, 855, 47, 618, 47, 474, 42, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 637, 51, 126, 23, 962, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 132, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 135, 606, 135, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 910, 20, 909, 123, 1156, 20, 1155, 123, 1172, 20, 1171, 123, 736, 20, 735, 123, 245, 20, 244, 123, 362, 20, 361, 123, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 130, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 911, 0, 55, 0, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 967, 52, 892, 52, 712, 52, 213, 52, 125, 52, 961, 52, 621, 52, 840, 52, 862, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 424, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 1016, 0, 120, 0, 146, 0, 398, 0, 462, 0, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 902, 82, 110, 0, 221, 0, 1034, 0, 164, 0, 145, 84, 993, 133] }, "pc/1.12": { legacy: true, blocks: [1, 30, 2, 42, 3, 51, 5, 129, 6, 2, 7, 0, 9, 3, 12, 52, 13, 23, 17, 2, 18, 130, 19, 0, 20, 0, 24, 0, 28, 20, 33, 0, 55, 0, 57, 0, 58, 0, 61, 54, 66, 30, 67, 42, 68, 51, 70, 129, 71, 2, 72, 0, 74, 3, 77, 52, 78, 23, 82, 2, 87, 0, 88, 0, 89, 0, 90, 20, 91, 70, 92, 0, 93, 42, 94, 0, 96, 0, 106, 0, 107, 0, 108, 0, 109, 20, 111, 0, 112, 70, 113, 0, 114, 42, 115, 0, 117, 0, 118, 2, 119, 0, 124, 55, 125, 52, 126, 23, 128, 0, 133, 0, 134, 0, 135, 0, 136, 20, 137, 0, 138, 47, 139, 70, 140, 0, 141, 42, 142, 0, 144, 0, 152, 40, 154, 44, 160, 26, 162, 20, 163, 132, 168, 61, 187, 24, 188, 20, 194, 0, 195, 0, 197, 0, 198, 0, 201, 72, 202, 71, 203, 0, 205, 0, 206, 0, 207, 0, 212, 0, 213, 52, 214, 23, 215, 135, 216, 0, 217, 58, 218, 61, 219, 65, 240, 0, 242, 0, 269, 0, 271, 0, 277, 0, 278, 0, 279, 0, 280, 20, 281, 70, 282, 0, 283, 42, 284, 0, 286, 0, 287, 20, 288, 0, 290, 30, 291, 42, 292, 51, 294, 129, 295, 2, 296, 0, 298, 3, 301, 52, 302, 23, 306, 2, 307, 0, 310, 66, 319, 0, 350, 130, 351, 0, 352, 0, 353, 0, 357, 0, 359, 9, 360, 0, 366, 9, 367, 0, 368, 0, 369, 0, 370, 0, 371, 0, 372, 57, 373, 70, 374, 0, 378, 0, 379, 31, 395, 27, 396, 0, 397, 21, 404, 0, 408, 54, 409, 28, 411, 0, 412, 42, 414, 0, 415, 0, 416, 0, 418, 0, 422, 0, 423, 1, 424, 0, 425, 0, 430, 0, 431, 0, 432, 0, 433, 20, 434, 70, 435, 0, 436, 42, 437, 0, 439, 0, 444, 0, 445, 0, 446, 0, 447, 20, 448, 70, 449, 0, 450, 42, 451, 0, 453, 0, 456, 2, 458, 64, 461, 67, 466, 0, 467, 0, 468, 0, 469, 0, 471, 0, 472, 0, 473, 0, 474, 42, 475, 0, 477, 30, 478, 0, 479, 46, 480, 20, 482, 41, 484, 30, 485, 42, 486, 51, 488, 129, 489, 2, 490, 0, 492, 3, 495, 52, 496, 23, 500, 2, 503, 31, 505, 0, 506, 0, 508, 14, 509, 5, 513, 34, 519, 0, 520, 0, 521, 0, 522, 20, 523, 70, 524, 0, 525, 42, 526, 0, 528, 0, 533, 0, 534, 0, 535, 0, 536, 20, 537, 70, 538, 0, 539, 42, 540, 0, 542, 0, 543, 64, 545, 14, 547, 0, 552, 0, 553, 0, 554, 0, 555, 20, 556, 70, 557, 0, 558, 42, 559, 0, 561, 0, 568, 0, 569, 0, 570, 0, 571, 20, 572, 70, 573, 0, 574, 42, 575, 0, 577, 0, 578, 0, 599, 0, 600, 26, 603, 0, 606, 135, 610, 0, 611, 16, 618, 47, 619, 1, 620, 42, 621, 52, 622, 23, 624, 0, 626, 43, 627, 0, 629, 54, 630, 0, 632, 0, 633, 137, 634, 34, 635, 30, 636, 42, 637, 51, 639, 129, 640, 2, 641, 0, 642, 35, 643, 3, 646, 52, 647, 23, 648, 46, 651, 2, 652, 75, 653, 0, 660, 0, 661, 0, 662, 0, 663, 20, 664, 70, 665, 0, 666, 42, 667, 0, 668, 0, 670, 0, 671, 0, 687, 0, 711, 14, 712, 52, 719, 0, 720, 0, 721, 0, 722, 20, 724, 70, 725, 0, 726, 42, 727, 0, 728, 0, 730, 0, 731, 13, 732, 15, 737, 1, 739, 0, 757, 0, 760, 0, 767, 0, 768, 26, 769, 0, 770, 0, 774, 0, 775, 0, 776, 0, 777, 0, 783, 0, 784, 0, 785, 0, 786, 0, 789, 0, 792, 0, 798, 0, 799, 0, 801, 0, 809, 130, 810, 0, 813, 0, 818, 26, 823, 0, 824, 0, 825, 0, 826, 20, 827, 70, 828, 0, 829, 42, 830, 0, 832, 0, 833, 0, 834, 2, 835, 52, 836, 23, 837, 0, 839, 2, 840, 52, 841, 23, 842, 131, 847, 11, 850, 0, 851, 0, 852, 0, 853, 20, 854, 0, 855, 47, 859, 0, 860, 0, 861, 0, 862, 52, 863, 23, 865, 70, 866, 0, 867, 42, 868, 0, 869, 0, 871, 0, 872, 0, 873, 36, 874, 36, 875, 37, 876, 38, 877, 25, 879, 45, 880, 61, 889, 14, 890, 0, 891, 0, 892, 52, 893, 23, 901, 0, 908, 121, 909, 123, 910, 20, 911, 0, 917, 0, 920, 0, 923, 0, 926, 0, 929, 39, 930, 0, 934, 0, 938, 0, 939, 0, 942, 30, 943, 42, 944, 51, 946, 129, 947, 2, 948, 0, 950, 3, 953, 52, 954, 23, 958, 2, 959, 13, 960, 0, 961, 52, 962, 23, 964, 0, 965, 34, 966, 35, 967, 52, 993, 133, 994, 0, 995, 40, 996, 14, 1001, 14, 1004, 0, 1008, 17, 1009, 0, 1012, 24, 1014, 60, 1015, 59, 1033, 49, 1035, 31, 1036, 20, 1057, 5, 1136, 0, 1137, 26, 1138, 123, 1142, 0, 1143, 0, 1144, 0, 1145, 20, 1146, 70, 1147, 0, 1148, 42, 1149, 0, 1150, 0, 1151, 20, 1152, 0, 1161, 0, 1162, 0, 1163, 0, 1164, 20, 1165, 70, 1166, 0, 1167, 42, 1168, 0, 1170, 0] }, "pc/1.11": { legacy: true, blocks: [1, 30, 2, 42, 3, 51, 5, 129, 6, 2, 7, 0, 9, 3, 12, 52, 13, 23, 17, 2, 18, 130, 19, 0, 20, 0, 24, 0, 28, 20, 33, 0, 55, 0, 57, 0, 58, 0, 61, 54, 66, 30, 67, 42, 68, 51, 70, 129, 71, 2, 72, 0, 74, 3, 77, 52, 78, 23, 82, 2, 87, 0, 91, 70, 92, 0, 93, 42, 94, 0, 96, 0, 106, 0, 111, 0, 112, 70, 113, 0, 114, 42, 115, 0, 117, 0, 118, 2, 119, 0, 124, 55, 125, 52, 126, 23, 128, 0, 133, 0, 137, 0, 138, 47, 139, 70, 140, 0, 141, 42, 142, 0, 144, 0, 152, 40, 154, 44, 160, 26, 162, 20, 163, 132, 168, 61, 187, 24, 188, 20, 194, 0, 195, 0, 197, 0, 198, 0, 201, 72, 202, 71, 203, 0, 205, 0, 206, 0, 207, 0, 212, 0, 213, 52, 214, 23, 215, 135, 216, 0, 217, 58, 218, 61, 219, 65, 240, 0, 242, 0, 269, 0, 271, 0, 277, 0, 281, 70, 282, 0, 283, 42, 284, 0, 286, 0, 287, 20, 288, 0, 290, 30, 291, 42, 292, 51, 294, 129, 295, 2, 296, 0, 298, 3, 301, 52, 302, 23, 306, 2, 307, 0, 310, 66, 319, 0, 350, 130, 351, 0, 352, 0, 353, 0, 357, 0, 359, 9, 360, 0, 366, 9, 367, 0, 368, 0, 369, 0, 370, 0, 371, 0, 372, 57, 373, 70, 374, 0, 378, 0, 379, 31, 395, 27, 396, 0, 397, 21, 404, 0, 408, 54, 409, 28, 411, 0, 412, 42, 414, 0, 415, 0, 416, 0, 418, 0, 422, 0, 423, 1, 424, 0, 425, 0, 430, 0, 434, 70, 435, 0, 436, 42, 437, 0, 439, 0, 444, 0, 448, 70, 449, 0, 450, 42, 451, 0, 453, 0, 456, 2, 458, 64, 461, 67, 466, 0, 467, 0, 468, 0, 469, 0, 471, 0, 472, 0, 473, 0, 474, 42, 475, 0, 477, 30, 478, 0, 479, 46, 480, 20, 482, 41, 484, 30, 485, 42, 486, 51, 488, 129, 489, 2, 490, 0, 492, 3, 495, 52, 496, 23, 500, 2, 503, 31, 505, 0, 506, 0, 508, 14, 509, 5, 513, 34, 519, 0, 523, 70, 524, 0, 525, 42, 526, 0, 528, 0, 533, 0, 537, 70, 538, 0, 539, 42, 540, 0, 542, 0, 543, 64, 545, 14, 547, 0, 552, 0, 556, 70, 557, 0, 558, 42, 559, 0, 561, 0, 568, 0, 572, 70, 573, 0, 574, 42, 575, 0, 577, 0, 578, 0, 599, 0, 600, 26, 603, 0, 606, 135, 610, 0, 611, 16, 618, 47, 619, 1, 620, 42, 621, 52, 622, 23, 624, 0, 626, 43, 627, 0, 629, 54, 630, 0, 632, 0, 633, 137, 634, 34, 635, 30, 636, 42, 637, 51, 639, 129, 640, 2, 641, 0, 642, 35, 643, 3, 646, 52, 647, 23, 648, 46, 651, 2, 652, 75, 653, 0, 660, 0, 664, 70, 665, 0, 666, 42, 667, 0, 668, 0, 670, 0, 671, 0, 687, 0, 711, 14, 712, 52, 719, 0, 724, 70, 725, 0, 726, 42, 727, 0, 728, 0, 730, 0, 731, 13, 732, 15, 737, 1, 739, 0, 757, 0, 760, 0, 767, 0, 768, 26, 769, 0, 770, 0, 774, 0, 775, 0, 776, 0, 777, 0, 783, 0, 784, 0, 785, 0, 786, 0, 789, 0, 792, 0, 798, 0, 799, 0, 801, 0, 809, 130, 810, 0, 813, 0, 818, 26, 823, 0, 827, 70, 828, 0, 829, 42, 830, 0, 832, 0, 833, 0, 834, 2, 835, 52, 836, 23, 837, 0, 839, 2, 840, 52, 841, 23, 842, 131, 847, 11, 850, 0, 854, 0, 855, 47, 859, 0, 860, 0, 861, 0, 862, 52, 863, 23, 865, 70, 866, 0, 867, 42, 868, 0, 869, 0, 871, 0, 872, 0, 873, 36, 874, 36, 875, 37, 876, 38, 877, 25, 879, 45, 880, 61, 889, 14, 890, 0, 891, 0, 892, 52, 893, 23, 901, 0, 908, 121, 909, 123, 910, 20, 911, 0, 917, 0, 920, 0, 923, 0, 926, 0, 929, 39, 930, 0, 934, 0, 938, 0, 939, 0, 942, 30, 943, 42, 944, 51, 946, 129, 947, 2, 948, 0, 950, 3, 953, 52, 954, 23, 958, 2, 959, 13, 960, 0, 961, 52, 962, 23, 964, 0, 965, 34, 966, 35, 967, 52, 993, 133, 994, 0, 995, 40, 996, 14, 1001, 14, 1004, 0, 1008, 17, 1009, 0, 1012, 24, 1014, 60, 1015, 59, 1033, 49, 1035, 31, 1036, 20, 1057, 5, 1136, 0, 1137, 26, 1138, 123, 1142, 0, 1146, 70, 1147, 0, 1148, 42, 1149, 0, 1150, 0, 1151, 20, 1152, 0, 1161, 0, 1165, 70, 1166, 0, 1167, 42, 1168, 0, 1170, 0] }, "pc/1.10": { legacy: true, blocks: [1, 30, 2, 42, 3, 51, 5, 129, 6, 2, 7, 0, 9, 3, 12, 52, 13, 23, 17, 2, 18, 130, 19, 0, 20, 0, 24, 0, 28, 20, 33, 0, 55, 0, 57, 0, 58, 0, 61, 54, 66, 30, 67, 42, 68, 51, 70, 129, 71, 2, 72, 0, 74, 3, 77, 52, 78, 23, 82, 2, 87, 0, 92, 0, 93, 42, 94, 0, 96, 0, 106, 0, 111, 0, 113, 0, 114, 42, 115, 0, 117, 0, 118, 2, 119, 0, 124, 55, 125, 52, 126, 23, 128, 0, 133, 0, 137, 0, 138, 47, 140, 0, 141, 42, 142, 0, 144, 0, 152, 40, 154, 44, 160, 26, 162, 20, 163, 132, 168, 61, 187, 24, 188, 20, 194, 0, 195, 0, 197, 0, 198, 0, 201, 72, 202, 71, 203, 0, 205, 0, 206, 0, 207, 0, 212, 0, 213, 52, 214, 23, 215, 135, 216, 0, 217, 58, 218, 61, 219, 65, 240, 0, 242, 0, 269, 0, 271, 0, 277, 0, 282, 0, 283, 42, 284, 0, 286, 0, 287, 20, 288, 0, 290, 30, 291, 42, 292, 51, 294, 129, 295, 2, 296, 0, 298, 3, 301, 52, 302, 23, 306, 2, 307, 0, 310, 66, 319, 0, 350, 130, 351, 0, 352, 0, 353, 0, 357, 0, 359, 9, 360, 0, 366, 9, 367, 0, 368, 0, 369, 0, 370, 0, 371, 0, 372, 57, 373, 70, 374, 0, 378, 0, 379, 31, 395, 27, 396, 0, 397, 21, 404, 0, 408, 54, 409, 28, 411, 0, 412, 42, 414, 0, 415, 0, 416, 0, 418, 0, 422, 0, 423, 1, 424, 0, 425, 0, 430, 0, 435, 0, 436, 42, 437, 0, 439, 0, 444, 0, 449, 0, 450, 42, 451, 0, 453, 0, 456, 2, 458, 64, 461, 67, 466, 0, 467, 0, 468, 0, 469, 0, 471, 0, 472, 0, 473, 0, 474, 42, 475, 0, 477, 30, 478, 0, 479, 46, 480, 20, 482, 41, 484, 30, 485, 42, 486, 51, 488, 129, 489, 2, 490, 0, 492, 3, 495, 52, 496, 23, 500, 2, 503, 31, 505, 0, 506, 0, 508, 14, 509, 5, 513, 34, 519, 0, 524, 0, 525, 42, 526, 0, 528, 0, 533, 0, 538, 0, 539, 42, 540, 0, 542, 0, 543, 64, 545, 14, 547, 0, 552, 0, 557, 0, 558, 42, 559, 0, 561, 0, 568, 0, 573, 0, 574, 42, 575, 0, 577, 0, 578, 0, 599, 0, 600, 26, 603, 0, 606, 135, 610, 0, 611, 16, 618, 47, 619, 1, 620, 42, 621, 52, 622, 23, 624, 0, 626, 43, 627, 0, 629, 54, 630, 0, 632, 0, 633, 137, 634, 34, 635, 30, 636, 42, 637, 51, 639, 129, 640, 2, 641, 0, 642, 35, 643, 3, 646, 52, 647, 23, 648, 46, 651, 2, 653, 0, 660, 0, 665, 0, 666, 42, 667, 0, 668, 0, 670, 0, 671, 0, 687, 0, 711, 14, 712, 52, 719, 0, 725, 0, 726, 42, 727, 0, 728, 0, 730, 0, 731, 13, 732, 15, 737, 1, 739, 0, 757, 0, 760, 0, 767, 0, 768, 26, 769, 0, 770, 0, 774, 0, 775, 0, 776, 0, 777, 0, 783, 0, 784, 0, 785, 0, 786, 0, 789, 0, 792, 0, 798, 0, 799, 0, 801, 0, 809, 130, 810, 0, 813, 0, 818, 26, 823, 0, 828, 0, 829, 42, 830, 0, 832, 0, 833, 0, 834, 2, 835, 52, 836, 23, 837, 0, 839, 2, 840, 52, 841, 23, 842, 131, 847, 11, 850, 0, 854, 0, 855, 47, 859, 0, 860, 0, 861, 0, 862, 52, 863, 23, 866, 0, 867, 42, 868, 0, 869, 0, 871, 0, 872, 0, 873, 36, 874, 36, 875, 37, 876, 38, 877, 25, 879, 45, 880, 61, 889, 14, 890, 0, 891, 0, 892, 52, 893, 23, 901, 0, 908, 121, 909, 123, 910, 20, 911, 0, 917, 0, 920, 0, 923, 0, 926, 0, 929, 39, 930, 0, 934, 0, 938, 0, 939, 0, 942, 30, 943, 42, 944, 51, 946, 129, 947, 2, 948, 0, 950, 3, 953, 52, 954, 23, 958, 2, 959, 13, 960, 0, 961, 52, 962, 23, 964, 0, 965, 34, 966, 35, 967, 52, 993, 133, 994, 0, 995, 40, 996, 14, 1001, 14, 1004, 0, 1008, 17, 1009, 0, 1012, 24, 1014, 60, 1015, 59, 1033, 49, 1035, 31, 1036, 20, 1057, 5, 1136, 0, 1137, 26, 1138, 123, 1142, 0, 1147, 0, 1148, 42, 1149, 0, 1150, 0, 1151, 20, 1152, 0, 1161, 0, 1166, 0, 1167, 42, 1168, 0, 1170, 0] }, "pc/1.9": { legacy: true, blocks: [1, 30, 2, 42, 3, 51, 5, 129, 6, 2, 7, 0, 9, 3, 12, 52, 13, 23, 17, 2, 18, 130, 19, 0, 20, 0, 24, 0, 28, 20, 33, 0, 55, 0, 57, 0, 58, 0, 61, 54, 66, 30, 67, 42, 68, 51, 70, 129, 71, 2, 72, 0, 74, 3, 77, 52, 78, 23, 82, 2, 87, 0, 92, 0, 93, 42, 94, 0, 96, 0, 106, 0, 111, 0, 113, 0, 114, 42, 115, 0, 117, 0, 119, 0, 124, 55, 125, 52, 126, 23, 128, 0, 133, 0, 137, 0, 138, 47, 140, 0, 141, 42, 142, 0, 144, 0, 152, 40, 154, 44, 160, 26, 162, 20, 163, 132, 168, 61, 187, 24, 188, 20, 194, 0, 195, 0, 197, 0, 198, 0, 201, 72, 202, 71, 203, 0, 205, 0, 206, 0, 207, 0, 212, 0, 213, 52, 214, 23, 215, 135, 216, 0, 217, 58, 218, 61, 219, 65, 240, 0, 242, 0, 269, 0, 271, 0, 277, 0, 282, 0, 283, 42, 284, 0, 286, 0, 287, 20, 288, 0, 290, 30, 291, 42, 292, 51, 294, 129, 295, 2, 296, 0, 298, 3, 301, 52, 302, 23, 306, 2, 307, 0, 310, 66, 319, 0, 350, 130, 351, 0, 352, 0, 353, 0, 357, 0, 359, 9, 360, 0, 366, 9, 367, 0, 368, 0, 369, 0, 370, 0, 371, 0, 372, 57, 373, 70, 374, 0, 378, 0, 379, 31, 395, 27, 396, 0, 397, 21, 404, 0, 408, 54, 409, 28, 411, 0, 412, 42, 414, 0, 415, 0, 416, 0, 418, 0, 422, 0, 423, 1, 424, 0, 425, 0, 430, 0, 435, 0, 436, 42, 437, 0, 439, 0, 444, 0, 449, 0, 450, 42, 451, 0, 453, 0, 456, 2, 458, 64, 461, 67, 466, 0, 467, 0, 468, 0, 469, 0, 471, 0, 472, 0, 473, 0, 474, 42, 475, 0, 477, 30, 478, 0, 479, 46, 480, 20, 482, 41, 484, 30, 485, 42, 486, 51, 488, 129, 489, 2, 490, 0, 492, 3, 495, 52, 496, 23, 500, 2, 503, 31, 505, 0, 506, 0, 508, 14, 509, 5, 513, 34, 519, 0, 524, 0, 525, 42, 526, 0, 528, 0, 533, 0, 538, 0, 539, 42, 540, 0, 542, 0, 543, 64, 545, 14, 547, 0, 552, 0, 557, 0, 558, 42, 559, 0, 561, 0, 568, 0, 573, 0, 574, 42, 575, 0, 577, 0, 599, 0, 600, 26, 603, 0, 606, 135, 610, 0, 611, 16, 618, 47, 619, 1, 620, 42, 621, 52, 622, 23, 624, 0, 626, 43, 627, 0, 629, 54, 632, 0, 633, 137, 634, 34, 635, 30, 636, 42, 637, 51, 639, 129, 640, 2, 641, 0, 642, 35, 643, 3, 646, 52, 647, 23, 648, 46, 651, 2, 653, 0, 660, 0, 665, 0, 666, 42, 667, 0, 668, 0, 670, 0, 671, 0, 687, 0, 711, 14, 712, 52, 719, 0, 725, 0, 726, 42, 727, 0, 728, 0, 730, 0, 731, 13, 732, 15, 737, 1, 739, 0, 757, 0, 760, 0, 767, 0, 768, 26, 769, 0, 770, 0, 774, 0, 775, 0, 776, 0, 777, 0, 783, 0, 784, 0, 785, 0, 786, 0, 789, 0, 792, 0, 798, 0, 799, 0, 801, 0, 809, 130, 810, 0, 813, 0, 818, 26, 823, 0, 828, 0, 829, 42, 830, 0, 832, 0, 833, 0, 834, 2, 835, 52, 836, 23, 837, 0, 839, 2, 840, 52, 841, 23, 842, 131, 847, 11, 850, 0, 854, 0, 855, 47, 860, 0, 861, 0, 862, 52, 863, 23, 866, 0, 867, 42, 868, 0, 869, 0, 871, 0, 872, 0, 873, 36, 874, 36, 875, 37, 876, 38, 877, 25, 879, 45, 880, 61, 889, 14, 890, 0, 891, 0, 892, 52, 893, 23, 901, 0, 908, 121, 909, 123, 910, 20, 911, 0, 917, 0, 920, 0, 923, 0, 926, 0, 929, 39, 930, 0, 934, 0, 938, 0, 939, 0, 942, 30, 943, 42, 944, 51, 946, 129, 947, 2, 948, 0, 950, 3, 953, 52, 954, 23, 958, 2, 959, 13, 960, 0, 961, 52, 962, 23, 964, 0, 965, 34, 966, 35, 967, 52, 993, 133, 995, 40, 996, 14, 1001, 14, 1004, 0, 1008, 17, 1009, 0, 1012, 24, 1014, 60, 1015, 59, 1033, 49, 1035, 31, 1036, 20, 1057, 5, 1136, 0, 1137, 26, 1138, 123, 1142, 0, 1147, 0, 1148, 42, 1149, 0, 1150, 0, 1151, 20, 1152, 0, 1161, 0, 1166, 0, 1167, 42, 1168, 0, 1170, 0] }, "pc/1.8": { legacy: true, blocks: [1, 30, 2, 42, 3, 51, 5, 129, 6, 2, 7, 0, 9, 3, 12, 52, 13, 23, 17, 2, 18, 130, 19, 0, 20, 0, 24, 0, 28, 20, 33, 0, 55, 0, 57, 0, 58, 0, 66, 30, 67, 42, 68, 51, 70, 129, 71, 2, 72, 0, 74, 3, 77, 52, 78, 23, 82, 2, 87, 0, 92, 0, 93, 42, 94, 0, 96, 0, 106, 0, 111, 0, 113, 0, 114, 42, 115, 0, 117, 0, 119, 0, 124, 55, 125, 52, 126, 23, 128, 0, 133, 0, 137, 0, 138, 47, 140, 0, 141, 42, 142, 0, 144, 0, 152, 40, 154, 44, 160, 26, 162, 20, 163, 132, 187, 24, 188, 20, 194, 0, 195, 0, 197, 0, 198, 0, 203, 0, 205, 0, 206, 0, 207, 0, 212, 0, 213, 52, 214, 23, 215, 135, 216, 0, 217, 58, 218, 61, 219, 65, 240, 0, 242, 0, 269, 0, 271, 0, 277, 0, 282, 0, 283, 42, 284, 0, 286, 0, 287, 20, 288, 0, 290, 30, 291, 42, 292, 51, 294, 129, 295, 2, 296, 0, 298, 3, 301, 52, 302, 23, 306, 2, 307, 0, 310, 66, 319, 0, 350, 130, 351, 0, 352, 0, 353, 0, 357, 0, 359, 9, 360, 0, 366, 9, 367, 0, 368, 0, 369, 0, 371, 0, 372, 57, 374, 0, 379, 31, 395, 27, 396, 0, 397, 21, 404, 0, 409, 28, 411, 0, 412, 42, 414, 0, 415, 0, 416, 0, 418, 0, 422, 0, 423, 1, 425, 0, 430, 0, 435, 0, 436, 42, 437, 0, 439, 0, 444, 0, 449, 0, 450, 42, 451, 0, 453, 0, 456, 2, 458, 64, 461, 67, 466, 0, 467, 0, 468, 0, 469, 0, 471, 0, 472, 0, 473, 0, 474, 42, 475, 0, 477, 30, 478, 0, 479, 46, 480, 20, 482, 41, 484, 30, 485, 42, 486, 51, 488, 129, 489, 2, 490, 0, 492, 3, 495, 52, 496, 23, 500, 2, 503, 31, 505, 0, 506, 0, 508, 14, 509, 5, 513, 34, 519, 0, 524, 0, 525, 42, 526, 0, 528, 0, 533, 0, 538, 0, 539, 42, 540, 0, 542, 0, 543, 64, 545, 14, 547, 0, 552, 0, 557, 0, 558, 42, 559, 0, 561, 0, 568, 0, 573, 0, 574, 42, 575, 0, 577, 0, 599, 0, 600, 26, 603, 0, 606, 135, 610, 0, 611, 16, 618, 47, 619, 1, 620, 42, 621, 52, 622, 23, 624, 0, 626, 43, 627, 0, 629, 54, 632, 0, 633, 137, 634, 34, 635, 30, 636, 42, 637, 51, 639, 129, 640, 2, 641, 0, 642, 35, 643, 3, 646, 52, 647, 23, 648, 46, 651, 2, 653, 0, 660, 0, 665, 0, 666, 42, 667, 0, 668, 0, 670, 0, 671, 0, 687, 0, 711, 14, 712, 52, 719, 0, 725, 0, 726, 42, 727, 0, 728, 0, 730, 0, 731, 13, 732, 15, 737, 1, 739, 0, 757, 0, 760, 0, 767, 0, 768, 26, 769, 0, 770, 0, 774, 0, 775, 0, 776, 0, 777, 0, 783, 0, 784, 0, 785, 0, 786, 0, 789, 0, 792, 0, 798, 0, 799, 0, 801, 0, 809, 130, 810, 0, 813, 0, 818, 26, 823, 0, 828, 0, 829, 42, 830, 0, 832, 0, 837, 0, 839, 2, 840, 52, 841, 23, 842, 131, 847, 11, 850, 0, 854, 0, 855, 47, 860, 0, 861, 0, 862, 52, 863, 23, 866, 0, 867, 42, 868, 0, 869, 0, 871, 0, 872, 0, 873, 36, 874, 36, 875, 37, 876, 38, 877, 25, 879, 45, 889, 14, 890, 0, 891, 0, 892, 52, 893, 23, 901, 0, 908, 121, 909, 123, 910, 20, 911, 0, 917, 0, 920, 0, 923, 0, 926, 0, 929, 39, 930, 0, 934, 0, 938, 0, 939, 0, 942, 30, 943, 42, 944, 51, 946, 129, 947, 2, 948, 0, 950, 3, 953, 52, 954, 23, 958, 2, 959, 13, 960, 0, 961, 52, 962, 23, 964, 0, 965, 34, 966, 35, 967, 52, 995, 40, 996, 14, 1001, 14, 1004, 0, 1008, 17, 1009, 0, 1012, 24, 1014, 60, 1015, 59, 1033, 49, 1035, 31, 1036, 20, 1057, 5, 1136, 0, 1137, 26, 1138, 123, 1142, 0, 1147, 0, 1148, 42, 1149, 0, 1150, 0, 1151, 20, 1152, 0, 1161, 0, 1166, 0, 1167, 42, 1168, 0, 1170, 0] }, "pc/1.21.3~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7] }, "pc/1.21.1~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 1025, 52, 1026, 23, 1027, 53, 763, 0, 764, 52, 765, 23, 766, 53, 199, 0, 1024, 0, 1021, 52, 1022, 23, 1023, 53, 200, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 672, 0, 1119, 0, 380, 0, 190, 0, 1089, 0, 1104, 0, 1073, 0, 1059, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 227, 30, 386, 30, 678, 30, 1125, 30, 1065, 30, 1079, 30, 1095, 30, 1110, 30, 233, 46, 390, 46, 682, 46, 1129, 46, 1069, 46, 1083, 46, 1099, 46, 1114, 46, 229, 7, 388, 7, 1127, 7, 680, 7, 1067, 7, 1081, 7, 1112, 7, 1097, 7, 224, 104, 383, 104, 1122, 104, 675, 104, 1062, 104, 1076, 104, 1107, 104, 1092, 104, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114, 241, 115, 1013, 116, 1031, 117, 457, 7] }, "pc/1.20.5~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114] }, "pc/1.20.4~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114] }, "pc/1.20.3~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 176, 0, 296, 0, 586, 0, 44, 0, 41, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 178, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 998, 6, 860, 0, 425, 0, 997, 6, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 175, 2, 295, 2, 585, 2, 589, 7, 617, 2, 35, 2, 989, 2, 973, 2, 981, 2, 970, 2, 975, 2, 979, 2, 985, 2, 983, 2, 972, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 186, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 976, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 174, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 905, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 1010, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 189, 18, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 180, 121, 494, 121, 300, 121, 591, 121, 48, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 185, 31, 499, 31, 305, 31, 596, 31, 53, 31, 638, 122, 945, 122, 69, 122, 4, 122, 173, 122, 487, 122, 293, 122, 251, 122, 1042, 122, 583, 122, 40, 122, 649, 31, 956, 31, 80, 31, 15, 31, 184, 31, 498, 31, 304, 31, 595, 31, 263, 31, 1054, 31, 52, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 177, 35, 297, 35, 587, 35, 45, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 183, 46, 303, 46, 594, 46, 51, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 817, 0, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 802, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 778, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 169, 34, 289, 34, 579, 34, 36, 34, 909, 62, 910, 63, 1155, 62, 1156, 63, 1171, 62, 1172, 63, 735, 62, 736, 63, 244, 62, 245, 63, 361, 62, 362, 63, 713, 62, 714, 63, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 182, 23, 302, 23, 593, 23, 50, 23, 43, 23, 911, 0, 55, 7, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 181, 52, 301, 52, 592, 52, 49, 52, 42, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 172, 51, 292, 51, 582, 51, 39, 51, 943, 42, 67, 42, 485, 42, 2, 42, 171, 42, 291, 42, 581, 42, 38, 42, 942, 30, 66, 30, 484, 30, 1, 30, 170, 30, 290, 30, 580, 30, 37, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 1011, 73, 733, 74, 734, 14, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 928, 78, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 156, 101, 896, 0, 900, 50, 897, 102, 899, 103, 223, 0, 381, 0, 1120, 0, 673, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 723, 110, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0, 332, 114] }, "pc/1.19.4~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 586, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 585, 2, 589, 7, 617, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 983, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 591, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 596, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 587, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 594, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 579, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 593, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 592, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 582, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 581, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 580, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0] }, "pc/1.19.3~released": { legacy: false, blocks: [19, 0, 960, 0, 418, 0, 760, 0, 353, 0, 757, 0, 24, 0, 739, 0, 423, 1, 357, 0, 207, 0, 737, 1, 212, 0, 641, 0, 948, 0, 72, 0, 490, 0, 7, 0, 296, 0, 586, 0, 643, 3, 950, 3, 74, 3, 492, 3, 9, 3, 298, 3, 588, 4, 58, 0, 1057, 5, 509, 5, 890, 0, 860, 0, 425, 0, 416, 0, 342, 0, 478, 0, 343, 0, 206, 0, 338, 0, 625, 0, 640, 2, 947, 2, 71, 2, 489, 2, 6, 2, 295, 2, 585, 2, 589, 7, 617, 2, 989, 2, 973, 2, 981, 2, 970, 2, 979, 2, 985, 2, 983, 2, 651, 2, 958, 2, 82, 2, 500, 2, 17, 2, 306, 2, 597, 2, 986, 2, 990, 2, 974, 2, 982, 2, 971, 2, 980, 2, 984, 2, 639, 8, 946, 8, 70, 8, 488, 8, 5, 8, 294, 8, 584, 8, 32, 8, 406, 8, 939, 0, 1136, 0, 411, 0, 506, 0, 344, 0, 505, 0, 359, 9, 891, 0, 197, 0, 271, 0, 633, 120, 1139, 11, 657, 11, 565, 11, 516, 11, 1158, 11, 549, 11, 716, 11, 427, 11, 530, 11, 274, 11, 820, 11, 103, 11, 130, 11, 441, 11, 847, 11, 84, 11, 809, 12, 350, 12, 959, 13, 216, 0, 422, 0, 396, 0, 319, 0, 903, 0, 1002, 14, 731, 13, 732, 15, 1152, 0, 670, 0, 577, 0, 528, 0, 1170, 0, 561, 0, 730, 0, 439, 0, 542, 0, 286, 0, 832, 0, 117, 0, 144, 0, 453, 0, 871, 0, 96, 0, 611, 16, 288, 0, 767, 0, 111, 0, 20, 0, 33, 0, 869, 0, 668, 0, 1150, 0, 728, 0, 671, 0, 235, 0, 1154, 0, 546, 0, 137, 0, 854, 0, 415, 0, 475, 0, 128, 0, 1008, 17, 119, 0, 603, 0, 653, 0, 1009, 0, 1036, 20, 397, 21, 932, 0, 938, 0, 647, 23, 187, 24, 877, 25, 352, 0, 340, 0, 351, 0, 242, 0, 1137, 26, 395, 27, 409, 28, 645, 121, 952, 121, 76, 121, 11, 121, 494, 121, 300, 121, 591, 121, 635, 30, 503, 31, 842, 32, 214, 23, 650, 31, 957, 31, 81, 31, 16, 31, 499, 31, 305, 31, 596, 31, 513, 34, 966, 35, 477, 30, 642, 35, 949, 35, 73, 35, 491, 35, 8, 35, 297, 35, 587, 35, 874, 36, 345, 36, 875, 37, 876, 38, 965, 34, 929, 39, 466, 0, 930, 0, 152, 40, 203, 0, 995, 40, 482, 41, 636, 42, 817, 0, 632, 0, 934, 0, 935, 0, 56, 2, 742, 2, 936, 0, 937, 20, 414, 0, 626, 43, 162, 20, 480, 20, 154, 44, 879, 45, 1147, 0, 665, 0, 573, 0, 524, 0, 1166, 0, 557, 0, 725, 0, 435, 0, 538, 0, 282, 0, 828, 0, 113, 0, 140, 0, 449, 0, 866, 0, 92, 0, 648, 46, 955, 46, 79, 46, 497, 46, 14, 46, 303, 46, 594, 46, 964, 0, 610, 0, 240, 0, 198, 0, 688, 0, 616, 0, 472, 0, 468, 0, 473, 0, 471, 0, 469, 0, 467, 0, 138, 47, 855, 47, 618, 47, 474, 42, 167, 48, 412, 42, 599, 0, 30, 20, 29, 20, 818, 26, 600, 26, 1033, 49, 413, 50, 637, 51, 126, 23, 962, 23, 614, 23, 619, 1, 547, 0, 624, 0, 620, 42, 622, 23, 629, 54, 369, 0, 124, 55, 163, 0, 1058, 56, 510, 0, 808, 56, 371, 0, 372, 57, 374, 0, 360, 0, 873, 36, 217, 58, 893, 23, 368, 0, 341, 0, 379, 31, 1015, 59, 1014, 60, 367, 0, 954, 23, 78, 23, 496, 23, 218, 61, 57, 0, 215, 53, 606, 53, 404, 0, 792, 0, 801, 0, 774, 0, 789, 0, 769, 0, 784, 0, 791, 0, 786, 0, 783, 0, 798, 0, 775, 0, 770, 0, 772, 0, 800, 0, 794, 0, 805, 0, 797, 0, 795, 0, 780, 0, 790, 0, 806, 0, 799, 0, 776, 0, 785, 0, 777, 0, 160, 26, 768, 26, 634, 34, 941, 34, 65, 34, 483, 34, 0, 34, 289, 34, 579, 34, 909, 123, 910, 20, 1155, 123, 1156, 20, 1171, 123, 1172, 20, 735, 123, 736, 20, 244, 123, 245, 20, 361, 123, 362, 20, 28, 20, 188, 20, 287, 20, 1012, 24, 543, 64, 458, 64, 219, 65, 310, 66, 872, 0, 627, 0, 461, 67, 837, 0, 194, 0, 839, 2, 841, 23, 18, 12, 366, 9, 1149, 0, 667, 0, 575, 0, 526, 0, 1168, 0, 559, 0, 727, 0, 437, 0, 540, 0, 284, 0, 830, 0, 115, 0, 142, 0, 451, 0, 868, 0, 94, 0, 1148, 42, 666, 42, 574, 42, 525, 42, 1167, 42, 558, 42, 726, 42, 436, 42, 539, 42, 283, 42, 829, 42, 114, 42, 141, 42, 450, 42, 867, 42, 93, 42, 13, 23, 302, 23, 593, 23, 911, 0, 55, 0, 514, 68, 479, 46, 810, 0, 813, 0, 307, 0, 815, 23, 812, 23, 309, 23, 814, 52, 811, 52, 308, 52, 901, 0, 456, 2, 1142, 0, 660, 0, 568, 0, 519, 0, 1161, 0, 552, 0, 719, 0, 430, 0, 533, 0, 277, 0, 823, 0, 106, 0, 133, 0, 444, 0, 850, 0, 87, 0, 1004, 0, 205, 0, 687, 0, 996, 14, 545, 14, 889, 14, 711, 14, 1001, 14, 508, 14, 1138, 123, 656, 123, 564, 123, 515, 123, 1157, 123, 548, 123, 715, 123, 426, 123, 529, 123, 273, 123, 819, 123, 102, 123, 129, 123, 440, 123, 846, 123, 83, 123, 1151, 20, 669, 20, 576, 20, 527, 20, 1169, 20, 560, 20, 729, 20, 438, 20, 541, 20, 285, 20, 831, 20, 116, 20, 143, 20, 452, 20, 870, 20, 95, 20, 861, 0, 195, 0, 269, 0, 863, 23, 646, 52, 953, 52, 77, 52, 495, 52, 12, 52, 301, 52, 592, 52, 967, 52, 927, 52, 892, 52, 272, 52, 712, 52, 213, 52, 125, 52, 961, 52, 613, 52, 621, 52, 840, 52, 862, 52, 270, 52, 835, 52, 926, 0, 923, 0, 917, 0, 920, 0, 944, 51, 68, 51, 486, 51, 3, 51, 292, 51, 582, 51, 943, 42, 67, 42, 485, 42, 2, 42, 291, 42, 581, 42, 942, 30, 66, 30, 484, 30, 1, 30, 290, 30, 580, 30, 373, 70, 202, 71, 201, 72, 833, 0, 834, 2, 836, 23, 378, 0, 61, 54, 358, 0, 370, 0, 880, 61, 168, 61, 408, 54, 578, 0, 630, 0, 859, 0, 118, 2, 994, 0, 652, 75, 907, 70, 1146, 70, 664, 70, 572, 70, 523, 70, 1165, 70, 556, 70, 724, 70, 434, 70, 537, 70, 281, 70, 827, 70, 112, 70, 139, 70, 448, 70, 865, 70, 91, 70, 1145, 20, 663, 20, 571, 20, 522, 20, 1164, 20, 555, 20, 722, 20, 433, 20, 536, 20, 280, 20, 826, 20, 109, 20, 136, 20, 447, 20, 853, 20, 90, 20, 1143, 0, 661, 0, 569, 0, 520, 0, 1162, 0, 553, 0, 720, 0, 431, 0, 534, 0, 278, 0, 824, 0, 107, 0, 134, 0, 445, 0, 851, 0, 88, 0, 1144, 0, 662, 0, 570, 0, 521, 0, 1163, 0, 554, 0, 721, 0, 432, 0, 535, 0, 279, 0, 825, 0, 108, 0, 135, 0, 446, 0, 852, 0, 89, 0, 501, 76, 502, 0, 364, 0, 1028, 77, 329, 0, 312, 0, 316, 0, 321, 0, 325, 0, 1017, 0, 121, 0, 147, 0, 399, 0, 463, 0, 328, 80, 311, 80, 315, 80, 320, 80, 324, 80, 1016, 80, 120, 80, 146, 80, 398, 80, 462, 80, 330, 80, 313, 80, 317, 80, 322, 80, 326, 80, 1018, 80, 122, 80, 148, 80, 400, 80, 464, 80, 331, 81, 314, 81, 318, 81, 323, 81, 327, 81, 1019, 81, 123, 81, 149, 81, 401, 81, 465, 81, 902, 82, 110, 0, 221, 80, 46, 0, 34, 83, 773, 0, 1034, 0, 164, 0, 145, 84, 762, 23, 922, 23, 608, 23, 759, 23, 605, 23, 376, 23, 968, 23, 925, 23, 919, 23, 420, 23, 26, 23, 857, 23, 741, 23, 355, 23, 761, 52, 921, 52, 607, 52, 758, 52, 604, 52, 375, 52, 924, 52, 918, 52, 419, 52, 25, 52, 856, 52, 740, 52, 354, 52, 127, 53, 816, 53, 864, 53, 609, 53, 421, 53, 963, 53, 615, 53, 623, 53, 27, 53, 858, 53, 894, 53, 377, 53, 356, 53, 895, 85, 563, 20, 54, 86, 915, 28, 101, 28, 161, 0, 403, 0, 454, 87, 512, 88, 914, 0, 969, 20, 62, 89, 504, 90, 933, 90, 157, 91, 931, 91, 999, 54, 1052, 2, 992, 2, 1043, 2, 991, 2, 1044, 0, 1041, 0, 1056, 0, 1047, 0, 628, 0, 261, 2, 978, 2, 252, 2, 977, 2, 253, 0, 250, 0, 906, 0, 1134, 76, 1135, 0, 1029, 76, 1030, 0, 256, 0, 254, 0, 1045, 0, 259, 52, 1050, 52, 255, 35, 1046, 35, 248, 42, 1039, 42, 262, 46, 1053, 46, 249, 51, 1040, 51, 260, 23, 1051, 23, 246, 34, 1037, 34, 247, 30, 1038, 30, 258, 121, 1049, 121, 264, 31, 1055, 31, 993, 92, 481, 93, 220, 95, 1003, 64, 59, 96, 60, 96, 459, 0, 460, 0, 631, 0, 23, 0, 265, 0, 887, 97, 781, 0, 803, 0, 782, 0, 804, 0, 562, 0, 97, 0, 99, 23, 100, 53, 98, 52, 743, 0, 747, 0, 239, 0, 193, 0, 744, 52, 745, 23, 746, 53, 410, 0, 751, 23, 750, 52, 749, 35, 748, 34, 752, 53, 192, 0, 238, 0, 838, 0, 158, 98, 1140, 98, 658, 98, 566, 98, 517, 98, 1159, 98, 550, 98, 717, 98, 428, 98, 531, 98, 275, 98, 821, 98, 104, 98, 131, 98, 442, 98, 848, 98, 85, 98, 159, 36, 1141, 36, 659, 36, 567, 36, 518, 36, 1160, 36, 551, 36, 718, 36, 429, 36, 532, 36, 276, 36, 822, 36, 105, 36, 132, 36, 443, 36, 849, 36, 86, 36, 21, 0, 150, 0, 22, 99, 507, 99, 598, 99, 912, 99, 1020, 0, 155, 0, 1007, 0, 807, 0, 898, 100, 896, 0, 900, 50, 897, 102, 899, 103, 673, 0, 1120, 0, 381, 0, 223, 0, 231, 0, 339, 0, 683, 0, 1130, 0, 391, 0, 266, 0, 685, 23, 1132, 23, 393, 23, 268, 23, 684, 52, 1131, 52, 392, 52, 267, 52, 1061, 0, 1105, 0, 1074, 0, 1090, 0, 1100, 0, 1115, 0, 1084, 0, 1070, 0, 1102, 23, 1117, 23, 1086, 23, 1072, 23, 1101, 52, 1116, 52, 1085, 52, 1071, 52, 544, 106, 738, 107, 365, 0, 165, 108, 166, 109, 940, 0, 31, 0, 405, 0, 602, 0, 601, 0, 63, 112, 64, 31, 913, 113, 455, 7, 888, 0, 612, 0, 333, 2, 208, 0, 210, 23, 209, 52, 211, 53, 753, 0, 755, 23, 754, 52, 756, 53, 349, 0, 347, 23, 346, 52, 348, 53, 337, 0, 335, 23, 334, 52, 336, 53, 191, 0, 236, 0, 237, 0, 470, 2, 916, 0, 845, 0, 843, 0, 844, 0, 771, 0, 787, 0, 654, 2, 1032, 2, 710, 2, 407, 0, 878, 0] } }, sigs: [[], [["snowy", ["true", "false"], 1]], [["axis", ["x", "y", "z"], 1]], [["stage", ["0", "1"], 0]], [["age", ["0", "1", "2", "3", "4"], 0], ["hanging", ["true", "false"], 1], ["stage", ["0", "1"], 0], ["waterlogged", ["true", "false"], 1]], [["level", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["dusted", ["0", "1", "2", "3"], 0]], [["waterlogged", ["true", "false"], 1]], [["distance", ["1", "2", "3", "4", "5", "6", "7"], 6], ["persistent", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 0], ["triggered", ["true", "false"], 1]], [["instrument", ["harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime", "xylophone", "iron_xylophone", "cow_bell", "didgeridoo", "bit", "banjo", "pling", "trumpet", "trumpet_exposed", "trumpet_oxidized", "trumpet_weathered", "zombie", "skeleton", "creeper", "dragon", "wither_skeleton", "piglin", "custom_head"], 0], ["note", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"], 0], ["powered", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["occupied", ["true", "false"], 1], ["part", ["head", "foot"], 1]], [["powered", ["true", "false"], 1], ["shape", ["north_south", "east_west", "ascending_east", "ascending_west", "ascending_north", "ascending_south"], 0], ["waterlogged", ["true", "false"], 1]], [["extended", ["true", "false"], 1], ["facing", ["north", "east", "south", "west", "up", "down"], 0]], [["half", ["upper", "lower"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 0], ["short", ["true", "false"], 1], ["type", ["normal", "sticky"], 0]], [["facing", ["north", "east", "south", "west", "up", "down"], 0], ["type", ["normal", "sticky"], 0]], [["unstable", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["slot_0_occupied", ["true", "false"], 1], ["slot_1_occupied", ["true", "false"], 1], ["slot_2_occupied", ["true", "false"], 1], ["slot_3_occupied", ["true", "false"], 1], ["slot_4_occupied", ["true", "false"], 1], ["slot_5_occupied", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["powered", ["true", "false"], 1], ["side_chain", ["unconnected", "right", "center", "left"], 0], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0]], [["age", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["up", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["axis", ["x", "y", "z"], 1], ["creaking_heart_state", ["uprooted", "dormant", "awake"], 0], ["natural", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["half", ["top", "bottom"], 1], ["shape", ["straight", "inner_left", "inner_right", "outer_left", "outer_right"], 0], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["type", ["single", "left", "right"], 0], ["waterlogged", ["true", "false"], 1]], [["east", ["up", "side", "none"], 2], ["north", ["up", "side", "none"], 2], ["power", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["south", ["up", "side", "none"], 2], ["west", ["up", "side", "none"], 2]], [["age", ["0", "1", "2", "3", "4", "5", "6", "7"], 0]], [["moisture", ["0", "1", "2", "3", "4", "5", "6", "7"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["lit", ["true", "false"], 1]], [["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 8], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["half", ["upper", "lower"], 1], ["hinge", ["left", "right"], 0], ["open", ["true", "false"], 1], ["powered", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["waterlogged", ["true", "false"], 1]], [["shape", ["north_south", "east_west", "ascending_east", "ascending_west", "ascending_north", "ascending_south", "south_east", "south_west", "north_west", "north_east"], 0], ["waterlogged", ["true", "false"], 1]], [["attached", ["true", "false"], 1], ["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 8], ["waterlogged", ["true", "false"], 1]], [["face", ["floor", "wall", "ceiling"], 1], ["facing", ["north", "south", "west", "east"], 0], ["powered", ["true", "false"], 1]], [["powered", ["true", "false"], 1]], [["lit", ["true", "false"], 1]], [["lit", ["true", "false"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["lit", ["true", "false"], 0]], [["layers", ["1", "2", "3", "4", "5", "6", "7", "8"], 0]], [["age", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["has_record", ["true", "false"], 1]], [["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["axis", ["x", "z"], 0]], [["bites", ["0", "1", "2", "3", "4", "5", "6"], 0]], [["delay", ["1", "2", "3", "4"], 0], ["facing", ["north", "south", "west", "east"], 0], ["locked", ["true", "false"], 1], ["powered", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["half", ["top", "bottom"], 1], ["open", ["true", "false"], 1], ["powered", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["down", ["true", "false"], 0], ["east", ["true", "false"], 0], ["north", ["true", "false"], 0], ["south", ["true", "false"], 0], ["up", ["true", "false"], 0], ["west", ["true", "false"], 0]], [["axis", ["x", "y", "z"], 1], ["waterlogged", ["true", "false"], 1]], [["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["up", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["down", ["true", "false"], 1], ["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["up", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["in_wall", ["true", "false"], 1], ["open", ["true", "false"], 1], ["powered", ["true", "false"], 1]], [["type", ["top", "bottom", "double"], 1], ["waterlogged", ["true", "false"], 1]], [["east", ["none", "low", "tall"], 0], ["north", ["none", "low", "tall"], 0], ["south", ["none", "low", "tall"], 0], ["up", ["true", "false"], 0], ["waterlogged", ["true", "false"], 1], ["west", ["none", "low", "tall"], 0]], [["age", ["0", "1", "2", "3"], 0]], [["has_bottle_0", ["true", "false"], 1], ["has_bottle_1", ["true", "false"], 1], ["has_bottle_2", ["true", "false"], 1]], [["level", ["1", "2", "3"], 0]], [["eye", ["true", "false"], 1], ["facing", ["north", "south", "west", "east"], 0]], [["age", ["0", "1", "2"], 0], ["facing", ["north", "south", "west", "east"], 0]], [["attached", ["true", "false"], 1], ["facing", ["north", "south", "west", "east"], 0], ["powered", ["true", "false"], 1]], [["attached", ["true", "false"], 1], ["disarmed", ["true", "false"], 1], ["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["powered", ["true", "false"], 1], ["south", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["conditional", ["true", "false"], 1], ["facing", ["north", "east", "south", "west", "up", "down"], 0]], [["powered", ["true", "false"], 1], ["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["powered", ["true", "false"], 1]], [["power", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["mode", ["compare", "subtract"], 0], ["powered", ["true", "false"], 1]], [["inverted", ["true", "false"], 1], ["power", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["enabled", ["true", "false"], 0], ["facing", ["down", "north", "south", "west", "east"], 0]], [["level", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 15], ["waterlogged", ["true", "false"], 1]], [["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 8]], [["facing", ["north", "east", "south", "west", "up", "down"], 4]], [["down", ["true", "false"], 1], ["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["up", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["age", ["0", "1", "2", "3", "4", "5"], 0]], [["age", ["0", "1"], 0]], [["age", ["0", "1", "2", "3", "4"], 0], ["half", ["upper", "lower"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 2], ["powered", ["true", "false"], 1]], [["age", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24", "25"], 0]], [["eggs", ["1", "2", "3", "4"], 0], ["hatch", ["0", "1", "2"], 0]], [["hatch", ["0", "1", "2"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["hydration", ["0", "1", "2", "3"], 0], ["waterlogged", ["true", "false"], 1]], [["waterlogged", ["true", "false"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["waterlogged", ["true", "false"], 0]], [["pickles", ["1", "2", "3", "4"], 0], ["waterlogged", ["true", "false"], 0]], [["age", ["0", "1"], 0], ["leaves", ["none", "small", "large"], 0], ["stage", ["0", "1"], 0]], [["drag", ["true", "false"], 0]], [["bottom", ["true", "false"], 1], ["distance", ["0", "1", "2", "3", "4", "5", "6", "7"], 7], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 0], ["open", ["true", "false"], 1]], [["face", ["floor", "wall", "ceiling"], 1], ["facing", ["north", "south", "west", "east"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["has_book", ["true", "false"], 1], ["powered", ["true", "false"], 1]], [["attachment", ["floor", "ceiling", "single_wall", "double_wall"], 0], ["facing", ["north", "south", "west", "east"], 0], ["powered", ["true", "false"], 1]], [["hanging", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["lit", ["true", "false"], 0], ["signal_fire", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["mode", ["save", "load", "corner", "data"], 1]], [["orientation", ["down_east", "down_north", "down_south", "down_west", "up_east", "up_north", "up_south", "up_west", "west_up", "east_up", "north_up", "south_up"], 10]], [["mode", ["start", "log", "fail", "accept"], 0]], [["level", ["0", "1", "2", "3", "4", "5", "6", "7", "8"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["honey_level", ["0", "1", "2", "3", "4", "5"], 0]], [["charges", ["0", "1", "2", "3", "4"], 0]], [["candles", ["1", "2", "3", "4"], 0], ["lit", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 4], ["waterlogged", ["true", "false"], 1]], [["power", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["sculk_sensor_phase", ["inactive", "active", "cooldown"], 0], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["power", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["sculk_sensor_phase", ["inactive", "active", "cooldown"], 0], ["waterlogged", ["true", "false"], 1]], [["bloom", ["true", "false"], 1]], [["can_summon", ["true", "false"], 1], ["shrieking", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["lit", ["true", "false"], 1], ["powered", ["true", "false"], 1]], [["copper_golem_pose", ["standing", "sitting", "running", "star"], 0], ["facing", ["north", "south", "west", "east"], 0], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "east", "south", "west", "up", "down"], 4], ["powered", ["true", "false"], 1], ["waterlogged", ["true", "false"], 1]], [["thickness", ["tip_merge", "tip", "frustum", "middle", "base"], 1], ["vertical_direction", ["up", "down"], 0], ["waterlogged", ["true", "false"], 1]], [["age", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24", "25"], 0], ["berries", ["true", "false"], 1]], [["berries", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["flower_amount", ["1", "2", "3", "4"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["segment_amount", ["1", "2", "3", "4"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["tilt", ["none", "unstable", "partial", "full"], 0], ["waterlogged", ["true", "false"], 1]], [["facing", ["north", "south", "west", "east"], 0], ["half", ["upper", "lower"], 1], ["waterlogged", ["true", "false"], 1]], [["cracked", ["true", "false"], 1], ["facing", ["north", "south", "west", "east"], 0], ["waterlogged", ["true", "false"], 1]], [["crafting", ["true", "false"], 1], ["orientation", ["down_east", "down_north", "down_south", "down_west", "up_east", "up_north", "up_south", "up_west", "west_up", "east_up", "north_up", "south_up"], 10], ["triggered", ["true", "false"], 1]], [["ominous", ["true", "false"], 1], ["trial_spawner_state", ["inactive", "waiting_for_players", "active", "waiting_for_reward_ejection", "ejecting_reward", "cooldown"], 0]], [["facing", ["north", "south", "west", "east"], 0], ["ominous", ["true", "false"], 1], ["vault_state", ["inactive", "active", "unlocking", "ejecting"], 0]], [["bottom", ["true", "false"], 0], ["east", ["none", "low", "tall"], 0], ["north", ["none", "low", "tall"], 0], ["south", ["none", "low", "tall"], 0], ["west", ["none", "low", "tall"], 0]], [["tip", ["true", "false"], 0]], [["instrument", ["harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime", "xylophone", "iron_xylophone", "cow_bell", "didgeridoo", "bit", "banjo", "pling", "zombie", "skeleton", "creeper", "dragon", "wither_skeleton", "piglin", "custom_head"], 0], ["note", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"], 0], ["powered", ["true", "false"], 1]], [["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["waterlogged", ["true", "false"], 1]], [["attached", ["true", "false"], 1], ["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0], ["waterlogged", ["true", "false"], 1]], [["rotation", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"], 0]], [["active", ["true", "false"], 1], ["axis", ["x", "y", "z"], 1], ["natural", ["true", "false"], 1]], [["axis", ["x", "y", "z"], 1], ["creaking", ["disabled", "dormant", "active"], 0]], [["trial_spawner_state", ["inactive", "waiting_for_players", "active", "waiting_for_reward_ejection", "ejecting_reward", "cooldown"], 0]], [["age", ["0", "1", "2"], 0]], [["instrument", ["harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime", "xylophone", "iron_xylophone", "cow_bell", "didgeridoo", "bit", "banjo", "pling"], 0], ["note", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"], 0], ["powered", ["true", "false"], 1]], [["distance", ["1", "2", "3", "4", "5", "6", "7"], 6], ["persistent", ["true", "false"], 1]], [["powered", ["true", "false"], 1], ["shape", ["north_south", "east_west", "ascending_east", "ascending_west", "ascending_north", "ascending_south"], 0]], [["shape", ["north_south", "east_west", "ascending_east", "ascending_west", "ascending_north", "ascending_south", "south_east", "south_west", "north_west", "north_east"], 0]], [["level", ["0", "1", "2", "3"], 0]], [["mode", ["save", "load", "corner", "data"], 0]], [["hanging", ["true", "false"], 1]], [["east", ["true", "false"], 1], ["north", ["true", "false"], 1], ["south", ["true", "false"], 1], ["up", ["true", "false"], 0], ["waterlogged", ["true", "false"], 1], ["west", ["true", "false"], 1]], [["attachment", ["floor", "ceiling", "single_wall", "double_wall"], 0], ["facing", ["north", "south", "west", "east"], 0]], [["instrument", ["harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime", "xylophone"], 0], ["note", ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24"], 0], ["powered", ["true", "false"], 1]]], displayNames: { air: "Air", stone: "Stone", granite: "Granite", polished_granite: "Polished Granite", diorite: "Diorite", polished_diorite: "Polished Diorite", andesite: "Andesite", polished_andesite: "Polished Andesite", grass_block: "Grass Block", dirt: "Dirt", coarse_dirt: "Coarse Dirt", podzol: "Podzol", cobblestone: "Cobblestone", oak_planks: "Oak Planks", spruce_planks: "Spruce Planks", birch_planks: "Birch Planks", jungle_planks: "Jungle Planks", acacia_planks: "Acacia Planks", cherry_planks: "Cherry Planks", dark_oak_planks: "Dark Oak Planks", pale_oak_wood: "Pale Oak Wood", pale_oak_planks: "Pale Oak Planks", mangrove_planks: "Mangrove Planks", bamboo_planks: "Bamboo Planks", bamboo_mosaic: "Bamboo Mosaic", oak_sapling: "Oak Sapling", spruce_sapling: "Spruce Sapling", birch_sapling: "Birch Sapling", jungle_sapling: "Jungle Sapling", acacia_sapling: "Acacia Sapling", cherry_sapling: "Cherry Sapling", dark_oak_sapling: "Dark Oak Sapling", pale_oak_sapling: "Pale Oak Sapling", mangrove_propagule: "Mangrove Propagule", bedrock: "Bedrock", water: "Water", lava: "Lava", sand: "Sand", suspicious_sand: "Suspicious Sand", red_sand: "Red Sand", gravel: "Gravel", suspicious_gravel: "Suspicious Gravel", gold_ore: "Gold Ore", deepslate_gold_ore: "Deepslate Gold Ore", iron_ore: "Iron Ore", deepslate_iron_ore: "Deepslate Iron Ore", coal_ore: "Coal Ore", deepslate_coal_ore: "Deepslate Coal Ore", nether_gold_ore: "Nether Gold Ore", oak_log: "Oak Log", spruce_log: "Spruce Log", birch_log: "Birch Log", jungle_log: "Jungle Log", acacia_log: "Acacia Log", cherry_log: "Cherry Log", dark_oak_log: "Dark Oak Log", pale_oak_log: "Pale Oak Log", mangrove_log: "Mangrove Log", mangrove_roots: "Mangrove Roots", muddy_mangrove_roots: "Muddy Mangrove Roots", bamboo_block: "Block of Bamboo", stripped_spruce_log: "Stripped Spruce Log", stripped_birch_log: "Stripped Birch Log", stripped_jungle_log: "Stripped Jungle Log", stripped_acacia_log: "Stripped Acacia Log", stripped_cherry_log: "Stripped Cherry Log", stripped_dark_oak_log: "Stripped Dark Oak Log", stripped_pale_oak_log: "Stripped Pale Oak Log", stripped_oak_log: "Stripped Oak Log", stripped_mangrove_log: "Stripped Mangrove Log", stripped_bamboo_block: "Block of Stripped Bamboo", oak_wood: "Oak Wood", spruce_wood: "Spruce Wood", birch_wood: "Birch Wood", jungle_wood: "Jungle Wood", acacia_wood: "Acacia Wood", cherry_wood: "Cherry Wood", dark_oak_wood: "Dark Oak Wood", mangrove_wood: "Mangrove Wood", stripped_oak_wood: "Stripped Oak Wood", stripped_spruce_wood: "Stripped Spruce Wood", stripped_birch_wood: "Stripped Birch Wood", stripped_jungle_wood: "Stripped Jungle Wood", stripped_acacia_wood: "Stripped Acacia Wood", stripped_cherry_wood: "Stripped Cherry Wood", stripped_dark_oak_wood: "Stripped Dark Oak Wood", stripped_pale_oak_wood: "Stripped Pale Oak Wood", stripped_mangrove_wood: "Stripped Mangrove Wood", oak_leaves: "Oak Leaves", spruce_leaves: "Spruce Leaves", birch_leaves: "Birch Leaves", jungle_leaves: "Jungle Leaves", acacia_leaves: "Acacia Leaves", cherry_leaves: "Cherry Leaves", dark_oak_leaves: "Dark Oak Leaves", pale_oak_leaves: "Pale Oak Leaves", mangrove_leaves: "Mangrove Leaves", azalea_leaves: "Azalea Leaves", flowering_azalea_leaves: "Flowering Azalea Leaves", sponge: "Sponge", wet_sponge: "Wet Sponge", glass: "Glass", lapis_ore: "Lapis Lazuli Ore", deepslate_lapis_ore: "Deepslate Lapis Lazuli Ore", lapis_block: "Lapis Lazuli Block", dispenser: "Dispenser", sandstone: "Sandstone", chiseled_sandstone: "Chiseled Sandstone", cut_sandstone: "Cut Sandstone", note_block: "Note Block", white_bed: "White Bed", orange_bed: "Orange Bed", magenta_bed: "Magenta Bed", light_blue_bed: "Light Blue Bed", yellow_bed: "Yellow Bed", lime_bed: "Lime Bed", pink_bed: "Pink Bed", gray_bed: "Gray Bed", light_gray_bed: "Light Gray Bed", cyan_bed: "Cyan Bed", purple_bed: "Purple Bed", blue_bed: "Blue Bed", brown_bed: "Brown Bed", green_bed: "Green Bed", red_bed: "Red Bed", black_bed: "Black Bed", powered_rail: "Powered Rail", detector_rail: "Detector Rail", sticky_piston: "Sticky Piston", cobweb: "Cobweb", short_grass: "Short Grass", fern: "Fern", dead_bush: "Dead Bush", bush: "Bush", short_dry_grass: "Short Dry Grass", tall_dry_grass: "Tall Dry Grass", seagrass: "Seagrass", tall_seagrass: "Tall Seagrass", piston: "Piston", piston_head: "Piston Head", white_wool: "White Wool", orange_wool: "Orange Wool", magenta_wool: "Magenta Wool", light_blue_wool: "Light Blue Wool", yellow_wool: "Yellow Wool", lime_wool: "Lime Wool", pink_wool: "Pink Wool", gray_wool: "Gray Wool", light_gray_wool: "Light Gray Wool", cyan_wool: "Cyan Wool", purple_wool: "Purple Wool", blue_wool: "Blue Wool", brown_wool: "Brown Wool", green_wool: "Green Wool", red_wool: "Red Wool", black_wool: "Black Wool", moving_piston: "Moving Piston", dandelion: "Dandelion", golden_dandelion: "Golden Dandelion", torchflower: "Torchflower", poppy: "Poppy", blue_orchid: "Blue Orchid", allium: "Allium", azure_bluet: "Azure Bluet", red_tulip: "Red Tulip", orange_tulip: "Orange Tulip", white_tulip: "White Tulip", pink_tulip: "Pink Tulip", oxeye_daisy: "Oxeye Daisy", cornflower: "Cornflower", wither_rose: "Wither Rose", lily_of_the_valley: "Lily of the Valley", brown_mushroom: "Brown Mushroom", red_mushroom: "Red Mushroom", gold_block: "Block of Gold", iron_block: "Block of Iron", bricks: "Bricks", tnt: "TNT", bookshelf: "Bookshelf", chiseled_bookshelf: "Chiseled Bookshelf", acacia_shelf: "Acacia Shelf", bamboo_shelf: "Bamboo Shelf", birch_shelf: "Birch Shelf", cherry_shelf: "Cherry Shelf", crimson_shelf: "Crimson Shelf", dark_oak_shelf: "Dark Oak Shelf", jungle_shelf: "Jungle Shelf", mangrove_shelf: "Mangrove Shelf", oak_shelf: "Oak Shelf", pale_oak_shelf: "Pale Oak Shelf", spruce_shelf: "Spruce Shelf", warped_shelf: "Warped Shelf", mossy_cobblestone: "Mossy Cobblestone", obsidian: "Obsidian", torch: "Torch", wall_torch: "Wall Torch", fire: "Fire", soul_fire: "Soul Fire", spawner: "Spawner", creaking_heart: "Creaking Heart", oak_stairs: "Oak Stairs", chest: "Chest", redstone_wire: "Redstone Dust", diamond_ore: "Diamond Ore", deepslate_diamond_ore: "Deepslate Diamond Ore", diamond_block: "Block of Diamond", crafting_table: "Crafting Table", wheat: "Wheat Crops", farmland: "Farmland", furnace: "Furnace", oak_sign: "Sign", spruce_sign: "Sign", birch_sign: "Sign", acacia_sign: "Sign", cherry_sign: "Cherry Sign", jungle_sign: "Sign", dark_oak_sign: "Sign", pale_oak_sign: "Pale Oak Sign", mangrove_sign: "Mangrove Sign", bamboo_sign: "Bamboo Sign", oak_door: "Oak Door", ladder: "Ladder", rail: "Rail", cobblestone_stairs: "Cobblestone Stairs", oak_wall_sign: "Wall Sign", spruce_wall_sign: "Wall Sign", birch_wall_sign: "Wall Sign", acacia_wall_sign: "Wall Sign", cherry_wall_sign: "Cherry Sign", jungle_wall_sign: "Wall Sign", dark_oak_wall_sign: "Wall Sign", pale_oak_wall_sign: "Pale Oak Sign", mangrove_wall_sign: "Mangrove Sign", bamboo_wall_sign: "Bamboo Sign", oak_hanging_sign: "Oak Hanging Sign", spruce_hanging_sign: "Spruce Hanging Sign", birch_hanging_sign: "Birch Hanging Sign", acacia_hanging_sign: "Acacia Hanging Sign", cherry_hanging_sign: "Cherry Hanging Sign", jungle_hanging_sign: "Jungle Hanging Sign", dark_oak_hanging_sign: "Dark Oak Hanging Sign", pale_oak_hanging_sign: "Pale Oak Hanging Sign", crimson_hanging_sign: "Crimson Hanging Sign", warped_hanging_sign: "Warped Hanging Sign", mangrove_hanging_sign: "Mangrove Hanging Sign", bamboo_hanging_sign: "Bamboo Hanging Sign", oak_wall_hanging_sign: "Oak Hanging Sign", spruce_wall_hanging_sign: "Spruce Hanging Sign", birch_wall_hanging_sign: "Birch Hanging Sign", acacia_wall_hanging_sign: "Acacia Hanging Sign", cherry_wall_hanging_sign: "Cherry Hanging Sign", jungle_wall_hanging_sign: "Jungle Hanging Sign", dark_oak_wall_hanging_sign: "Dark Oak Hanging Sign", pale_oak_wall_hanging_sign: "Pale Oak Hanging Sign", mangrove_wall_hanging_sign: "Mangrove Hanging Sign", crimson_wall_hanging_sign: "Crimson Hanging Sign", warped_wall_hanging_sign: "Warped Hanging Sign", bamboo_wall_hanging_sign: "Bamboo Hanging Sign", lever: "Lever", stone_pressure_plate: "Stone Pressure Plate", iron_door: "Iron Door", oak_pressure_plate: "Oak Pressure Plate", spruce_pressure_plate: "Spruce Pressure Plate", birch_pressure_plate: "Birch Pressure Plate", jungle_pressure_plate: "Jungle Pressure Plate", acacia_pressure_plate: "Acacia Pressure Plate", cherry_pressure_plate: "Cherry Pressure Plate", dark_oak_pressure_plate: "Dark Oak Pressure Plate", pale_oak_pressure_plate: "Pale Oak Pressure Plate", mangrove_pressure_plate: "Mangrove Pressure Plate", bamboo_pressure_plate: "Bamboo Pressure Plate", redstone_ore: "Redstone Ore", deepslate_redstone_ore: "Deepslate Redstone Ore", redstone_torch: "Redstone Torch", redstone_wall_torch: "Redstone Wall Torch", stone_button: "Stone Button", snow: "Snow", ice: "Ice", snow_block: "Snow Block", cactus: "Cactus", cactus_flower: "Cactus Flower", clay: "Clay", sugar_cane: "Sugar Cane", jukebox: "Jukebox", oak_fence: "Oak Fence", netherrack: "Netherrack", soul_sand: "Soul Sand", soul_soil: "Soul Soil", basalt: "Basalt", polished_basalt: "Polished Basalt", soul_torch: "Soul Torch", soul_wall_torch: "Soul Wall Torch", copper_torch: "Copper Torch", copper_wall_torch: "Copper Torch", glowstone: "Glowstone", nether_portal: "Nether Portal", carved_pumpkin: "Carved Pumpkin", jack_o_lantern: "Jack o'Lantern", cake: "Cake", repeater: "Redstone Repeater", white_stained_glass: "White Stained Glass", orange_stained_glass: "Orange Stained Glass", magenta_stained_glass: "Magenta Stained Glass", light_blue_stained_glass: "Light Blue Stained Glass", yellow_stained_glass: "Yellow Stained Glass", lime_stained_glass: "Lime Stained Glass", pink_stained_glass: "Pink Stained Glass", gray_stained_glass: "Gray Stained Glass", light_gray_stained_glass: "Light Gray Stained Glass", cyan_stained_glass: "Cyan Stained Glass", purple_stained_glass: "Purple Stained Glass", blue_stained_glass: "Blue Stained Glass", brown_stained_glass: "Brown Stained Glass", green_stained_glass: "Green Stained Glass", red_stained_glass: "Red Stained Glass", black_stained_glass: "Black Stained Glass", oak_trapdoor: "Oak Trapdoor", spruce_trapdoor: "Spruce Trapdoor", birch_trapdoor: "Birch Trapdoor", jungle_trapdoor: "Jungle Trapdoor", acacia_trapdoor: "Acacia Trapdoor", cherry_trapdoor: "Cherry Trapdoor", dark_oak_trapdoor: "Dark Oak Trapdoor", pale_oak_trapdoor: "Pale Oak Trapdoor", mangrove_trapdoor: "Mangrove Trapdoor", bamboo_trapdoor: "Bamboo Trapdoor", stone_bricks: "Stone Bricks", mossy_stone_bricks: "Mossy Stone Bricks", cracked_stone_bricks: "Cracked Stone Bricks", chiseled_stone_bricks: "Chiseled Stone Bricks", packed_mud: "Packed Mud", mud_bricks: "Mud Bricks", infested_stone: "Infested Stone", infested_cobblestone: "Infested Cobblestone", infested_stone_bricks: "Infested Stone Bricks", infested_mossy_stone_bricks: "Infested Mossy Stone Bricks", infested_cracked_stone_bricks: "Infested Cracked Stone Bricks", infested_chiseled_stone_bricks: "Infested Chiseled Stone Bricks", brown_mushroom_block: "Brown Mushroom Block", red_mushroom_block: "Red Mushroom Block", mushroom_stem: "Mushroom Stem", iron_bars: "Iron Bars", copper_bars: "Copper Bars", exposed_copper_bars: "Exposed Copper Bars", weathered_copper_bars: "Weathered Copper Bars", oxidized_copper_bars: "Oxidized Copper Bars", waxed_copper_bars: "Waxed Copper Bars", waxed_exposed_copper_bars: "Waxed Exposed Copper Bars", waxed_weathered_copper_bars: "Waxed Weathered Copper Bars", waxed_oxidized_copper_bars: "Waxed Oxidized Copper Bars", iron_chain: "Iron Chain", copper_chain: "Copper Chain", exposed_copper_chain: "Exposed Copper Chain", weathered_copper_chain: "Weathered Copper Chain", oxidized_copper_chain: "Oxidized Copper Chain", waxed_copper_chain: "Waxed Copper Chain", waxed_exposed_copper_chain: "Waxed Exposed Copper Chain", waxed_weathered_copper_chain: "Waxed Weathered Copper Chain", waxed_oxidized_copper_chain: "Waxed Oxidized Copper Chain", glass_pane: "Glass Pane", pumpkin: "Pumpkin", melon: "Melon", attached_pumpkin_stem: "Attached Pumpkin Stem", attached_melon_stem: "Attached Melon Stem", pumpkin_stem: "Pumpkin Stem", melon_stem: "Melon Stem", vine: "Vines", glow_lichen: "Glow Lichen", resin_clump: "Resin Clump", oak_fence_gate: "Oak Fence Gate", brick_stairs: "Brick Stairs", stone_brick_stairs: "Stone Brick Stairs", mud_brick_stairs: "Mud Brick Stairs", mycelium: "Mycelium", lily_pad: "Lily Pad", resin_block: "Block of Resin", resin_bricks: "Resin Bricks", resin_brick_stairs: "Resin Brick Stairs", resin_brick_slab: "Resin Brick Slab", resin_brick_wall: "Resin Brick Wall", chiseled_resin_bricks: "Chiseled Resin Bricks", nether_bricks: "Nether Bricks", nether_brick_fence: "Nether Brick Fence", nether_brick_stairs: "Nether Brick Stairs", nether_wart: "Nether Wart", enchanting_table: "Enchanting Table", brewing_stand: "Brewing Stand", cauldron: "Cauldron", water_cauldron: "Cauldron", lava_cauldron: "Cauldron", powder_snow_cauldron: "Cauldron", end_portal: "End Portal", end_portal_frame: "End Portal Frame", end_stone: "End Stone", dragon_egg: "Dragon Egg", redstone_lamp: "Redstone Lamp", cocoa: "Cocoa", sandstone_stairs: "Sandstone Stairs", emerald_ore: "Emerald Ore", deepslate_emerald_ore: "Deepslate Emerald Ore", ender_chest: "Ender Chest", tripwire_hook: "Tripwire Hook", tripwire: "Tripwire", emerald_block: "Block of Emerald", spruce_stairs: "Spruce Stairs", birch_stairs: "Birch Stairs", jungle_stairs: "Jungle Stairs", command_block: "Command Block", beacon: "Beacon", cobblestone_wall: "Cobblestone Wall", mossy_cobblestone_wall: "Mossy Cobblestone Wall", flower_pot: "Flower Pot", potted_torchflower: "Potted Torchflower", potted_oak_sapling: "Potted Oak Sapling", potted_spruce_sapling: "Potted Spruce Sapling", potted_birch_sapling: "Potted Birch Sapling", potted_jungle_sapling: "Potted Jungle Sapling", potted_acacia_sapling: "Potted Acacia Sapling", potted_cherry_sapling: "Potted Cherry Sapling", potted_dark_oak_sapling: "Potted Dark Oak Sapling", potted_pale_oak_sapling: "Potted Pale Oak Sapling", potted_mangrove_propagule: "Potted Mangrove Propagule", potted_fern: "Potted Fern", potted_dandelion: "Potted Dandelion", potted_golden_dandelion: "Potted Golden Dandelion", potted_poppy: "Potted Poppy", potted_blue_orchid: "Potted Blue Orchid", potted_allium: "Potted Allium", potted_azure_bluet: "Potted Azure Bluet", potted_red_tulip: "Potted Red Tulip", potted_orange_tulip: "Potted Orange Tulip", potted_white_tulip: "Potted White Tulip", potted_pink_tulip: "Potted Pink Tulip", potted_oxeye_daisy: "Potted Oxeye Daisy", potted_cornflower: "Flower Pot", potted_lily_of_the_valley: "Flower Pot", potted_wither_rose: "Flower Pot", potted_red_mushroom: "Potted Red Mushroom", potted_brown_mushroom: "Potted Brown Mushroom", potted_dead_bush: "Potted Dead Bush", potted_cactus: "Potted Cactus", carrots: "Carrots", potatoes: "Potatoes", oak_button: "Oak Button", spruce_button: "Spruce Button", birch_button: "Birch Button", jungle_button: "Jungle Button", acacia_button: "Acacia Button", cherry_button: "Cherry Button", dark_oak_button: "Dark Oak Button", pale_oak_button: "Pale Oak Button", mangrove_button: "Mangrove Button", bamboo_button: "Bamboo Button", skeleton_skull: "Skeleton Skull", skeleton_wall_skull: "Skeleton Wall Skull", wither_skeleton_skull: "Wither Skeleton Skull", wither_skeleton_wall_skull: "Wither Skeleton Wall Skull", zombie_head: "Zombie Head", zombie_wall_head: "Zombie Wall Head", player_head: "Player Head", player_wall_head: "Player Wall Head", creeper_head: "Creeper Head", creeper_wall_head: "Creeper Wall Head", dragon_head: "Dragon Head", dragon_wall_head: "Dragon Wall Head", piglin_head: "Piglin Head", piglin_wall_head: "Piglin Head", anvil: "Anvil", chipped_anvil: "Chipped Anvil", damaged_anvil: "Damaged Anvil", trapped_chest: "Trapped Chest", light_weighted_pressure_plate: "Light Weighted Pressure Plate", heavy_weighted_pressure_plate: "Heavy Weighted Pressure Plate", comparator: "Redstone Comparator", daylight_detector: "Daylight Detector", redstone_block: "Block of Redstone", nether_quartz_ore: "Nether Quartz Ore", hopper: "Hopper", quartz_block: "Block of Quartz", chiseled_quartz_block: "Chiseled Quartz Block", quartz_pillar: "Quartz Pillar", quartz_stairs: "Quartz Stairs", activator_rail: "Activator Rail", dropper: "Dropper", white_terracotta: "White Terracotta", orange_terracotta: "Orange Terracotta", magenta_terracotta: "Magenta Terracotta", light_blue_terracotta: "Light Blue Terracotta", yellow_terracotta: "Yellow Terracotta", lime_terracotta: "Lime Terracotta", pink_terracotta: "Pink Terracotta", gray_terracotta: "Gray Terracotta", light_gray_terracotta: "Light Gray Terracotta", cyan_terracotta: "Cyan Terracotta", purple_terracotta: "Purple Terracotta", blue_terracotta: "Blue Terracotta", brown_terracotta: "Brown Terracotta", green_terracotta: "Green Terracotta", red_terracotta: "Red Terracotta", black_terracotta: "Black Terracotta", white_stained_glass_pane: "White Stained Glass Pane", orange_stained_glass_pane: "Orange Stained Glass Pane", magenta_stained_glass_pane: "Magenta Stained Glass Pane", light_blue_stained_glass_pane: "Light Blue Stained Glass Pane", yellow_stained_glass_pane: "Yellow Stained Glass Pane", lime_stained_glass_pane: "Lime Stained Glass Pane", pink_stained_glass_pane: "Pink Stained Glass Pane", gray_stained_glass_pane: "Gray Stained Glass Pane", light_gray_stained_glass_pane: "Light Gray Stained Glass Pane", cyan_stained_glass_pane: "Cyan Stained Glass Pane", purple_stained_glass_pane: "Purple Stained Glass Pane", blue_stained_glass_pane: "Blue Stained Glass Pane", brown_stained_glass_pane: "Brown Stained Glass Pane", green_stained_glass_pane: "Green Stained Glass Pane", red_stained_glass_pane: "Red Stained Glass Pane", black_stained_glass_pane: "Black Stained Glass Pane", acacia_stairs: "Acacia Stairs", cherry_stairs: "Cherry Stairs", dark_oak_stairs: "Dark Oak Stairs", pale_oak_stairs: "Pale Oak Stairs", mangrove_stairs: "Mangrove Stairs", bamboo_stairs: "Bamboo Stairs", bamboo_mosaic_stairs: "Bamboo Mosaic Stairs", slime_block: "Slime Block", barrier: "Barrier", light: "Light", iron_trapdoor: "Iron Trapdoor", prismarine: "Prismarine", prismarine_bricks: "Prismarine Bricks", dark_prismarine: "Dark Prismarine", prismarine_stairs: "Prismarine Stairs", prismarine_brick_stairs: "Prismarine Brick Stairs", dark_prismarine_stairs: "Dark Prismarine Stairs", prismarine_slab: "Prismarine Slab", prismarine_brick_slab: "Prismarine Brick Slab", dark_prismarine_slab: "Dark Prismarine Slab", sea_lantern: "Sea Lantern", hay_block: "Hay Bale", white_carpet: "White Carpet", orange_carpet: "Orange Carpet", magenta_carpet: "Magenta Carpet", light_blue_carpet: "Light Blue Carpet", yellow_carpet: "Yellow Carpet", lime_carpet: "Lime Carpet", pink_carpet: "Pink Carpet", gray_carpet: "Gray Carpet", light_gray_carpet: "Light Gray Carpet", cyan_carpet: "Cyan Carpet", purple_carpet: "Purple Carpet", blue_carpet: "Blue Carpet", brown_carpet: "Brown Carpet", green_carpet: "Green Carpet", red_carpet: "Red Carpet", black_carpet: "Black Carpet", terracotta: "Terracotta", coal_block: "Block of Coal", packed_ice: "Packed Ice", sunflower: "Sunflower", lilac: "Lilac", rose_bush: "Rose Bush", peony: "Peony", tall_grass: "Tall Grass", large_fern: "Large Fern", white_banner: "White Banner", orange_banner: "Orange Banner", magenta_banner: "Magenta Banner", light_blue_banner: "Light Blue Banner", yellow_banner: "Yellow Banner", lime_banner: "Lime Banner", pink_banner: "Pink Banner", gray_banner: "Gray Banner", light_gray_banner: "Light Gray Banner", cyan_banner: "Cyan Banner", purple_banner: "Purple Banner", blue_banner: "Blue Banner", brown_banner: "Brown Banner", green_banner: "Green Banner", red_banner: "Red Banner", black_banner: "Black Banner", white_wall_banner: "White wall banner", orange_wall_banner: "Orange wall banner", magenta_wall_banner: "Magenta wall banner", light_blue_wall_banner: "Light blue wall banner", yellow_wall_banner: "Yellow wall banner", lime_wall_banner: "Lime wall banner", pink_wall_banner: "Pink wall banner", gray_wall_banner: "Gray wall banner", light_gray_wall_banner: "Light gray wall banner", cyan_wall_banner: "Cyan wall banner", purple_wall_banner: "Purple wall banner", blue_wall_banner: "Blue wall banner", brown_wall_banner: "Brown wall banner", green_wall_banner: "Green wall banner", red_wall_banner: "Red wall banner", black_wall_banner: "Black wall banner", red_sandstone: "Red Sandstone", chiseled_red_sandstone: "Chiseled Red Sandstone", cut_red_sandstone: "Cut Red Sandstone", red_sandstone_stairs: "Red Sandstone Stairs", oak_slab: "Oak Slab", spruce_slab: "Spruce Slab", birch_slab: "Birch Slab", jungle_slab: "Jungle Slab", acacia_slab: "Acacia Slab", cherry_slab: "Cherry Slab", dark_oak_slab: "Dark Oak Slab", pale_oak_slab: "Pale Oak Slab", mangrove_slab: "Mangrove Slab", bamboo_slab: "Bamboo Slab", bamboo_mosaic_slab: "Bamboo Mosaic Slab", stone_slab: "Stone Slab", smooth_stone_slab: "Stone Slab", sandstone_slab: "Sandstone Slab", cut_sandstone_slab: "Stone Slab", petrified_oak_slab: "Petrified Oak Slab", cobblestone_slab: "Cobblestone Slab", brick_slab: "Brick Slab", stone_brick_slab: "Stone Brick Slab", mud_brick_slab: "Mud Brick Slab", nether_brick_slab: "Nether Brick Slab", quartz_slab: "Quartz Slab", red_sandstone_slab: "Red Sandstone Slab", cut_red_sandstone_slab: "Stone Slab", purpur_slab: "Purpur Slab", smooth_stone: "Smooth Stone", smooth_sandstone: "Smooth Sandstone", smooth_quartz: "Smooth Quartz", smooth_red_sandstone: "Smooth Red Sandstone", spruce_fence_gate: "Spruce Fence Gate", birch_fence_gate: "Birch Fence Gate", jungle_fence_gate: "Jungle Fence Gate", acacia_fence_gate: "Acacia Fence Gate", cherry_fence_gate: "Cherry Fence Gate", dark_oak_fence_gate: "Dark Oak Fence Gate", pale_oak_fence_gate: "Pale Oak Fence Gate", mangrove_fence_gate: "Mangrove Fence Gate", bamboo_fence_gate: "Bamboo Fence Gate", spruce_fence: "Spruce Fence", birch_fence: "Birch Fence", jungle_fence: "Jungle Fence", acacia_fence: "Acacia Fence", cherry_fence: "Cherry Fence", dark_oak_fence: "Dark Oak Fence", pale_oak_fence: "Pale Oak Fence", mangrove_fence: "Mangrove Fence", bamboo_fence: "Bamboo Fence", spruce_door: "Spruce Door", birch_door: "Birch Door", jungle_door: "Jungle Door", acacia_door: "Acacia Door", cherry_door: "Cherry Door", dark_oak_door: "Dark Oak Door", pale_oak_door: "Pale Oak Door", mangrove_door: "Mangrove Door", bamboo_door: "Bamboo Door", end_rod: "End Rod", chorus_plant: "Chorus Plant", chorus_flower: "Chorus Flower", purpur_block: "Purpur Block", purpur_pillar: "Purpur Pillar", purpur_stairs: "Purpur Stairs", end_stone_bricks: "End Stone Bricks", torchflower_crop: "Torchflower Crop", pitcher_crop: "Pitcher Crop", pitcher_plant: "Pitcher Plant", beetroots: "Beetroots", dirt_path: "Dirt Path", end_gateway: "End Gateway", repeating_command_block: "Repeating Command Block", chain_command_block: "Chain Command Block", frosted_ice: "Frosted Ice", magma_block: "Magma Block", nether_wart_block: "Nether Wart Block", red_nether_bricks: "Red Nether Bricks", bone_block: "Bone Block", structure_void: "Structure Void", observer: "Observer", shulker_box: "Shulker Box", white_shulker_box: "White Shulker Box", orange_shulker_box: "Orange Shulker Box", magenta_shulker_box: "Magenta Shulker Box", light_blue_shulker_box: "Light Blue Shulker Box", yellow_shulker_box: "Yellow Shulker Box", lime_shulker_box: "Lime Shulker Box", pink_shulker_box: "Pink Shulker Box", gray_shulker_box: "Gray Shulker Box", light_gray_shulker_box: "Light Gray Shulker Box", cyan_shulker_box: "Cyan Shulker Box", purple_shulker_box: "Purple Shulker Box", blue_shulker_box: "Blue Shulker Box", brown_shulker_box: "Brown Shulker Box", green_shulker_box: "Green Shulker Box", red_shulker_box: "Red Shulker Box", black_shulker_box: "Black Shulker Box", white_glazed_terracotta: "White Glazed Terracotta", orange_glazed_terracotta: "Orange Glazed Terracotta", magenta_glazed_terracotta: "Magenta Glazed Terracotta", light_blue_glazed_terracotta: "Light Blue Glazed Terracotta", yellow_glazed_terracotta: "Yellow Glazed Terracotta", lime_glazed_terracotta: "Lime Glazed Terracotta", pink_glazed_terracotta: "Pink Glazed Terracotta", gray_glazed_terracotta: "Gray Glazed Terracotta", light_gray_glazed_terracotta: "Light Gray Glazed Terracotta", cyan_glazed_terracotta: "Cyan Glazed Terracotta", purple_glazed_terracotta: "Purple Glazed Terracotta", blue_glazed_terracotta: "Blue Glazed Terracotta", brown_glazed_terracotta: "Brown Glazed Terracotta", green_glazed_terracotta: "Green Glazed Terracotta", red_glazed_terracotta: "Red Glazed Terracotta", black_glazed_terracotta: "Black Glazed Terracotta", white_concrete: "White Concrete", orange_concrete: "Orange Concrete", magenta_concrete: "Magenta Concrete", light_blue_concrete: "Light Blue Concrete", yellow_concrete: "Yellow Concrete", lime_concrete: "Lime Concrete", pink_concrete: "Pink Concrete", gray_concrete: "Gray Concrete", light_gray_concrete: "Light Gray Concrete", cyan_concrete: "Cyan Concrete", purple_concrete: "Purple Concrete", blue_concrete: "Blue Concrete", brown_concrete: "Brown Concrete", green_concrete: "Green Concrete", red_concrete: "Red Concrete", black_concrete: "Black Concrete", white_concrete_powder: "White Concrete Powder", orange_concrete_powder: "Orange Concrete Powder", magenta_concrete_powder: "Magenta Concrete Powder", light_blue_concrete_powder: "Light Blue Concrete Powder", yellow_concrete_powder: "Yellow Concrete Powder", lime_concrete_powder: "Lime Concrete Powder", pink_concrete_powder: "Pink Concrete Powder", gray_concrete_powder: "Gray Concrete Powder", light_gray_concrete_powder: "Light Gray Concrete Powder", cyan_concrete_powder: "Cyan Concrete Powder", purple_concrete_powder: "Purple Concrete Powder", blue_concrete_powder: "Blue Concrete Powder", brown_concrete_powder: "Brown Concrete Powder", green_concrete_powder: "Green Concrete Powder", red_concrete_powder: "Red Concrete Powder", black_concrete_powder: "Black Concrete Powder", kelp: "Kelp", kelp_plant: "Kelp Plant", dried_kelp_block: "Dried Kelp Block", turtle_egg: "Turtle Egg", sniffer_egg: "Sniffer Egg", dried_ghast: "Dried Ghast", dead_tube_coral_block: "Dead Tube Coral Block", dead_brain_coral_block: "Dead Brain Coral Block", dead_bubble_coral_block: "Dead Bubble Coral Block", dead_fire_coral_block: "Dead Fire Coral Block", dead_horn_coral_block: "Dead Horn Coral Block", tube_coral_block: "Tube Coral Block", brain_coral_block: "Brain Coral Block", bubble_coral_block: "Bubble Coral Block", fire_coral_block: "Fire Coral Block", horn_coral_block: "Horn Coral Block", dead_tube_coral: "Dead Tube Coral", dead_brain_coral: "Dead Brain Coral", dead_bubble_coral: "Dead Bubble Coral", dead_fire_coral: "Dead Fire Coral", dead_horn_coral: "Dead Horn Coral", tube_coral: "Tube Coral", brain_coral: "Brain Coral", bubble_coral: "Bubble Coral", fire_coral: "Fire Coral", horn_coral: "Horn Coral", dead_tube_coral_fan: "Dead Tube Coral Fan", dead_brain_coral_fan: "Dead Brain Coral Fan", dead_bubble_coral_fan: "Dead Bubble Coral Fan", dead_fire_coral_fan: "Dead Fire Coral Fan", dead_horn_coral_fan: "Dead Horn Coral Fan", tube_coral_fan: "Tube Coral Fan", brain_coral_fan: "Brain Coral Fan", bubble_coral_fan: "Bubble Coral Fan", fire_coral_fan: "Fire Coral Fan", horn_coral_fan: "Horn Coral Fan", dead_tube_coral_wall_fan: "Dead Tube Coral Wall Fan", dead_brain_coral_wall_fan: "Dead Brain Coral Wall Fan", dead_bubble_coral_wall_fan: "Dead Bubble Coral Wall Fan", dead_fire_coral_wall_fan: "Dead Fire Coral Wall Fan", dead_horn_coral_wall_fan: "Dead Horn Coral Wall Fan", tube_coral_wall_fan: "Tube Coral Wall Fan", brain_coral_wall_fan: "Brain Coral Wall Fan", bubble_coral_wall_fan: "Bubble Coral Wall Fan", fire_coral_wall_fan: "Fire Coral Wall Fan", horn_coral_wall_fan: "Horn Coral Wall Fan", sea_pickle: "Sea Pickle", blue_ice: "Blue Ice", conduit: "Conduit", bamboo_sapling: "Bamboo Sapling", bamboo: "Bamboo", potted_bamboo: "Flower Pot", void_air: "Void Air", cave_air: "Cave Air", bubble_column: "Bubble Column", polished_granite_stairs: "Polished Granite Stairs", smooth_red_sandstone_stairs: "Smooth Red Sandstone Stairs", mossy_stone_brick_stairs: "Mossy Stone Brick Stairs", polished_diorite_stairs: "Polished Diorite Stairs", mossy_cobblestone_stairs: "Mossy Cobblestone Stairs", end_stone_brick_stairs: "End Stone Brick Stairs", stone_stairs: "Stone Stairs", smooth_sandstone_stairs: "Smooth Sandstone Stairs", smooth_quartz_stairs: "Smooth Quartz Stairs", granite_stairs: "Granite Stairs", andesite_stairs: "Andesite Stairs", red_nether_brick_stairs: "Nether Brick Stairs", polished_andesite_stairs: "Polished Andesite Stairs", diorite_stairs: "Diorite Stairs", polished_granite_slab: "Stone Slab", smooth_red_sandstone_slab: "Stone Slab", mossy_stone_brick_slab: "Stone Slab", polished_diorite_slab: "Stone Slab", mossy_cobblestone_slab: "Stone Slab", end_stone_brick_slab: "Stone Slab", smooth_sandstone_slab: "Stone Slab", smooth_quartz_slab: "Stone Slab", granite_slab: "Stone Slab", andesite_slab: "Stone Slab", red_nether_brick_slab: "Nether Brick Slab", polished_andesite_slab: "Stone Slab", diorite_slab: "Stone Slab", brick_wall: "Brick Wall", prismarine_wall: "Prismarine Wall", red_sandstone_wall: "Red Sandstone Wall", mossy_stone_brick_wall: "Mossy Stone Brick Wall", granite_wall: "Granite Wall", stone_brick_wall: "Stone Brick Wall", mud_brick_wall: "Mud Brick Wall", nether_brick_wall: "Nether Brick Wall", andesite_wall: "Andesite Wall", red_nether_brick_wall: "Red Nether Brick Wall", sandstone_wall: "Sandstone Wall", end_stone_brick_wall: "End Stone Brick Wall", diorite_wall: "Diorite Wall", scaffolding: "Scaffolding", loom: "Loom", barrel: "Barrel", smoker: "Smoker", blast_furnace: "Blast Furnace", cartography_table: "Cartography Table", fletching_table: "Fletching Table", grindstone: "Grindstone", lectern: "Lectern", smithing_table: "Smithing Table", stonecutter: "Stonecutter", bell: "Bell", lantern: "Lantern", soul_lantern: "Soul Lantern", copper_lantern: "Copper Lantern", exposed_copper_lantern: "Exposed Copper Lantern", weathered_copper_lantern: "Weathered Copper Lantern", oxidized_copper_lantern: "Oxidized Copper Lantern", waxed_copper_lantern: "Waxed Copper Lantern", waxed_exposed_copper_lantern: "Waxed Exposed Copper Lantern", waxed_weathered_copper_lantern: "Waxed Weathered Copper Lantern", waxed_oxidized_copper_lantern: "Waxed Oxidized Copper Lantern", campfire: "Campfire", soul_campfire: "Soul Campfire", sweet_berry_bush: "Sweet Berry Bush", warped_stem: "Warped Stem", stripped_warped_stem: "Stripped Warped Stem", warped_hyphae: "Warped Hyphae", stripped_warped_hyphae: "Stripped Warped Hyphae", warped_nylium: "Warped Nylium", warped_fungus: "Warped Fungus", warped_wart_block: "Warped Wart Block", warped_roots: "Warped Roots", nether_sprouts: "Nether Sprouts", crimson_stem: "Crimson Stem", stripped_crimson_stem: "Stripped Crimson Stem", crimson_hyphae: "Crimson Hyphae", stripped_crimson_hyphae: "Stripped Crimson Hyphae", crimson_nylium: "Crimson Nylium", crimson_fungus: "Crimson Fungus", shroomlight: "Shroomlight", weeping_vines: "Weeping Vines", weeping_vines_plant: "Weeping Vines Plant", twisting_vines: "Twisting Vines", twisting_vines_plant: "Twisting Vines Plant", crimson_roots: "Crimson Roots", crimson_planks: "Crimson Planks", warped_planks: "Warped Planks", crimson_slab: "Crimson Slab", warped_slab: "Warped Slab", crimson_pressure_plate: "Crimson Pressure Plate", warped_pressure_plate: "Warped Pressure Plate", crimson_fence: "Crimson Fence", warped_fence: "Warped Fence", crimson_trapdoor: "Crimson Trapdoor", warped_trapdoor: "Warped Trapdoor", crimson_fence_gate: "Crimson Fence Gate", warped_fence_gate: "Warped Fence Gate", crimson_stairs: "Crimson Stairs", warped_stairs: "Warped Stairs", crimson_button: "Crimson Button", warped_button: "Warped Button", crimson_door: "Crimson Door", warped_door: "Warped Door", crimson_sign: "Crimson Sign", warped_sign: "Warped Sign", crimson_wall_sign: "Crimson Wall Sign", warped_wall_sign: "Warped Wall Sign", structure_block: "Structure Block", jigsaw: "Jigsaw Block", test_block: "Test Block", test_instance_block: "Test Instance Block", composter: "Composter", target: "Target", bee_nest: "Bee Nest", beehive: "Beehive", honey_block: "Honey Block", honeycomb_block: "Honeycomb Block", netherite_block: "Block of Netherite", ancient_debris: "Ancient Debris", crying_obsidian: "Crying Obsidian", respawn_anchor: "Respawn Anchor", potted_crimson_fungus: "Potted Crimson Fungus", potted_warped_fungus: "Potted Warped Fungus", potted_crimson_roots: "Potted Crimson Roots", potted_warped_roots: "Potted Warped Roots", lodestone: "Lodestone", blackstone: "Blackstone", blackstone_stairs: "Blackstone Stairs", blackstone_wall: "Blackstone Wall", blackstone_slab: "Blackstone Slab", polished_blackstone: "Polished Blackstone", polished_blackstone_bricks: "Polished Blackstone Bricks", cracked_polished_blackstone_bricks: "Cracked Polished Blackstone Bricks", chiseled_polished_blackstone: "Chiseled Polished Blackstone", polished_blackstone_brick_slab: "Polished Blackstone Brick Slab", polished_blackstone_brick_stairs: "Polished Blackstone Brick Stairs", polished_blackstone_brick_wall: "Polished Blackstone Brick Wall", gilded_blackstone: "Gilded Blackstone", polished_blackstone_stairs: "Polished Blackstone Stairs", polished_blackstone_slab: "Polished Blackstone Slab", polished_blackstone_pressure_plate: "Polished Blackstone Pressure Plate", polished_blackstone_button: "Polished Blackstone Button", polished_blackstone_wall: "Polished Blackstone Wall", chiseled_nether_bricks: "Chiseled Nether Bricks", cracked_nether_bricks: "Cracked Nether Bricks", quartz_bricks: "Quartz Bricks", candle: "Candle", white_candle: "White Candle", orange_candle: "Orange Candle", magenta_candle: "Magenta Candle", light_blue_candle: "Light Blue Candle", yellow_candle: "Yellow Candle", lime_candle: "Lime Candle", pink_candle: "Pink Candle", gray_candle: "Gray Candle", light_gray_candle: "Light Gray Candle", cyan_candle: "Cyan Candle", purple_candle: "Purple Candle", blue_candle: "Blue Candle", brown_candle: "Brown Candle", green_candle: "Green Candle", red_candle: "Red Candle", black_candle: "Black Candle", candle_cake: "Air", white_candle_cake: "Air", orange_candle_cake: "Air", magenta_candle_cake: "Air", light_blue_candle_cake: "Air", yellow_candle_cake: "Air", lime_candle_cake: "Air", pink_candle_cake: "Air", gray_candle_cake: "Air", light_gray_candle_cake: "Air", cyan_candle_cake: "Air", purple_candle_cake: "Air", blue_candle_cake: "Air", brown_candle_cake: "Air", green_candle_cake: "Air", red_candle_cake: "Air", black_candle_cake: "Air", amethyst_block: "Block of Amethyst", budding_amethyst: "Budding Amethyst", amethyst_cluster: "Amethyst Cluster", large_amethyst_bud: "Large Amethyst Bud", medium_amethyst_bud: "Medium Amethyst Bud", small_amethyst_bud: "Small Amethyst Bud", tuff: "Tuff", tuff_slab: "Tuff Slab", tuff_stairs: "Tuff Stairs", tuff_wall: "Tuff Wall", polished_tuff: "Polished Tuff", polished_tuff_slab: "Polished Tuff Slab", polished_tuff_stairs: "Polished Tuff Stairs", polished_tuff_wall: "Polished Tuff Wall", chiseled_tuff: "Chiseled Tuff", tuff_bricks: "Tuff Bricks", tuff_brick_slab: "Tuff Brick Slab", tuff_brick_stairs: "Tuff Brick Stairs", tuff_brick_wall: "Tuff Brick Wall", chiseled_tuff_bricks: "Chiseled Tuff Bricks", calcite: "Calcite", tinted_glass: "Tinted Glass", powder_snow: "Powder Snow Bucket", sculk_sensor: "Sculk Sensor", calibrated_sculk_sensor: "Calibrated Sculk Sensor", sculk: "Sculk", sculk_vein: "Sculk Vein", sculk_catalyst: "Sculk Catalyst", sculk_shrieker: "Sculk Shrieker", copper_block: "Block of Copper", exposed_copper: "Exposed Copper", weathered_copper: "Weathered Copper", oxidized_copper: "Oxidized Copper", copper_ore: "Copper Ore", deepslate_copper_ore: "Deepslate Copper Ore", oxidized_cut_copper: "Oxidized Cut Copper", weathered_cut_copper: "Weathered Cut Copper", exposed_cut_copper: "Exposed Cut Copper", cut_copper: "Cut Copper", oxidized_chiseled_copper: "Oxidized Chiseled Copper", weathered_chiseled_copper: "Weathered Chiseled Copper", exposed_chiseled_copper: "Exposed Chiseled Copper", chiseled_copper: "Chiseled Copper", waxed_oxidized_chiseled_copper: "Waxed Oxidized Chiseled Copper", waxed_weathered_chiseled_copper: "Waxed Weathered Chiseled Copper", waxed_exposed_chiseled_copper: "Waxed Exposed Chiseled Copper", waxed_chiseled_copper: "Waxed Chiseled Copper", oxidized_cut_copper_stairs: "Oxidized Cut Copper Stairs", weathered_cut_copper_stairs: "Weathered Cut Copper Stairs", exposed_cut_copper_stairs: "Exposed Cut Copper Stairs", cut_copper_stairs: "Cut Copper Stairs", oxidized_cut_copper_slab: "Oxidized Cut Copper Slab", weathered_cut_copper_slab: "Weathered Cut Copper Slab", exposed_cut_copper_slab: "Exposed Cut Copper Slab", cut_copper_slab: "Cut Copper Slab", waxed_copper_block: "Waxed Block of Copper", waxed_weathered_copper: "Waxed Weathered Copper", waxed_exposed_copper: "Waxed Exposed Copper", waxed_oxidized_copper: "Waxed Oxidized Copper", waxed_oxidized_cut_copper: "Waxed Oxidized Cut Copper", waxed_weathered_cut_copper: "Waxed Weathered Cut Copper", waxed_exposed_cut_copper: "Waxed Exposed Cut Copper", waxed_cut_copper: "Waxed Cut Copper", waxed_oxidized_cut_copper_stairs: "Waxed Oxidized Cut Copper Stairs", waxed_weathered_cut_copper_stairs: "Waxed Weathered Cut Copper Stairs", waxed_exposed_cut_copper_stairs: "Waxed Exposed Cut Copper Stairs", waxed_cut_copper_stairs: "Waxed Cut Copper Stairs", waxed_oxidized_cut_copper_slab: "Waxed Oxidized Cut Copper Slab", waxed_weathered_cut_copper_slab: "Waxed Weathered Cut Copper Slab", waxed_exposed_cut_copper_slab: "Waxed Exposed Cut Copper Slab", waxed_cut_copper_slab: "Waxed Cut Copper Slab", copper_door: "Copper Door", exposed_copper_door: "Exposed Copper Door", oxidized_copper_door: "Oxidized Copper Door", weathered_copper_door: "Weathered Copper Door", waxed_copper_door: "Waxed Copper Door", waxed_exposed_copper_door: "Waxed Exposed Copper Door", waxed_oxidized_copper_door: "Waxed Oxidized Copper Door", waxed_weathered_copper_door: "Waxed Weathered Copper Door", copper_trapdoor: "Copper Trapdoor", exposed_copper_trapdoor: "Exposed Copper Trapdoor", oxidized_copper_trapdoor: "Oxidized Copper Trapdoor", weathered_copper_trapdoor: "Weathered Copper Trapdoor", waxed_copper_trapdoor: "Waxed Copper Trapdoor", waxed_exposed_copper_trapdoor: "Waxed Exposed Copper Trapdoor", waxed_oxidized_copper_trapdoor: "Waxed Oxidized Copper Trapdoor", waxed_weathered_copper_trapdoor: "Waxed Weathered Copper Trapdoor", copper_grate: "Copper Grate", exposed_copper_grate: "Exposed Copper Grate", weathered_copper_grate: "Weathered Copper Grate", oxidized_copper_grate: "Oxidized Copper Grate", waxed_copper_grate: "Waxed Copper Grate", waxed_exposed_copper_grate: "Waxed Exposed Copper Grate", waxed_weathered_copper_grate: "Waxed Weathered Copper Grate", waxed_oxidized_copper_grate: "Waxed Oxidized Copper Grate", copper_bulb: "Copper Bulb", exposed_copper_bulb: "Exposed Copper Bulb", weathered_copper_bulb: "Weathered Copper Bulb", oxidized_copper_bulb: "Oxidized Copper Bulb", waxed_copper_bulb: "Waxed Copper Bulb", waxed_exposed_copper_bulb: "Waxed Exposed Copper Bulb", waxed_weathered_copper_bulb: "Waxed Weathered Copper Bulb", waxed_oxidized_copper_bulb: "Waxed Oxidized Copper Bulb", copper_chest: "Copper Chest", exposed_copper_chest: "Exposed Copper Chest", weathered_copper_chest: "Weathered Copper Chest", oxidized_copper_chest: "Oxidized Copper Chest", waxed_copper_chest: "Waxed Copper Chest", waxed_exposed_copper_chest: "Waxed Exposed Copper Chest", waxed_weathered_copper_chest: "Waxed Weathered Copper Chest", waxed_oxidized_copper_chest: "Waxed Oxidized Copper Chest", copper_golem_statue: "Copper Golem Statue", exposed_copper_golem_statue: "Exposed Copper Golem Statue", weathered_copper_golem_statue: "Weathered Copper Golem Statue", oxidized_copper_golem_statue: "Oxidized Copper Golem Statue", waxed_copper_golem_statue: "Waxed Copper Golem Statue", waxed_exposed_copper_golem_statue: "Waxed Exposed Copper Golem Statue", waxed_weathered_copper_golem_statue: "Waxed Weathered Copper Golem Statue", waxed_oxidized_copper_golem_statue: "Waxed Oxidized Copper Golem Statue", lightning_rod: "Lightning Rod", exposed_lightning_rod: "Exposed Lightning Rod", weathered_lightning_rod: "Weathered Lightning Rod", oxidized_lightning_rod: "Oxidized Lightning Rod", waxed_lightning_rod: "Waxed Lightning Rod", waxed_exposed_lightning_rod: "Waxed Exposed Lightning Rod", waxed_weathered_lightning_rod: "Waxed Weathered Lightning Rod", waxed_oxidized_lightning_rod: "Waxed Oxidized Lightning Rod", pointed_dripstone: "Pointed Dripstone", dripstone_block: "Dripstone Block", cave_vines: "Glow Berries", cave_vines_plant: "Air", spore_blossom: "Spore Blossom", azalea: "Azalea", flowering_azalea: "Flowering Azalea", moss_carpet: "Moss Carpet", pink_petals: "Pink Petals", wildflowers: "Wildflowers", leaf_litter: "Leaf Litter", moss_block: "Moss Block", big_dripleaf: "Big Dripleaf", big_dripleaf_stem: "Air", small_dripleaf: "Small Dripleaf", hanging_roots: "Hanging Roots", rooted_dirt: "Rooted Dirt", mud: "Mud", deepslate: "Deepslate", cobbled_deepslate: "Cobbled Deepslate", cobbled_deepslate_stairs: "Cobbled Deepslate Stairs", cobbled_deepslate_slab: "Cobbled Deepslate Slab", cobbled_deepslate_wall: "Cobbled Deepslate Wall", polished_deepslate: "Polished Deepslate", polished_deepslate_stairs: "Polished Deepslate Stairs", polished_deepslate_slab: "Polished Deepslate Slab", polished_deepslate_wall: "Polished Deepslate Wall", deepslate_tiles: "Deepslate Tiles", deepslate_tile_stairs: "Deepslate Tile Stairs", deepslate_tile_slab: "Deepslate Tile Slab", deepslate_tile_wall: "Deepslate Tile Wall", deepslate_bricks: "Deepslate Bricks", deepslate_brick_stairs: "Deepslate Brick Stairs", deepslate_brick_slab: "Deepslate Brick Slab", deepslate_brick_wall: "Deepslate Brick Wall", chiseled_deepslate: "Chiseled Deepslate", cracked_deepslate_bricks: "Cracked Deepslate Bricks", cracked_deepslate_tiles: "Cracked Deepslate Tiles", infested_deepslate: "Infested Deepslate", smooth_basalt: "Smooth Basalt", raw_iron_block: "Block of Raw Iron", raw_copper_block: "Block of Raw Copper", raw_gold_block: "Block of Raw Gold", potted_azalea_bush: "Air", potted_flowering_azalea_bush: "Air", ochre_froglight: "Ochre Froglight", verdant_froglight: "Verdant Froglight", pearlescent_froglight: "Pearlescent Froglight", frogspawn: "Frogspawn", reinforced_deepslate: "Reinforced Deepslate", decorated_pot: "Decorated Pot", crafter: "Crafter", trial_spawner: "Trial Spawner", vault: "Vault", heavy_core: "Heavy Core", pale_moss_block: "Pale Moss Block", pale_moss_carpet: "Pale Moss Carpet", pale_hanging_moss: "Pale Hanging Moss", open_eyeblossom: "Open Eyeblossom", closed_eyeblossom: "Closed Eyeblossom", potted_open_eyeblossom: "Potted Open Eyeblossom", potted_closed_eyeblossom: "Potted Closed Eyeblossom", firefly_bush: "Firefly Bush", chain: "Chain", grass: "Grass", grass_path: "Grass Path", sign: "Sign", wall_sign: "Wall Sign" }, fullCubes: ["acacia_leaves", "acacia_log", "acacia_planks", "acacia_wood", "amethyst_block", "ancient_debris", "andesite", "azalea_leaves", "bamboo_block", "bamboo_mosaic", "bamboo_planks", "barrel", "barrier", "basalt", "beacon", "bedrock", "bee_nest", "beehive", "birch_leaves", "birch_log", "birch_planks", "birch_wood", "black_concrete", "black_concrete_powder", "black_glazed_terracotta", "black_shulker_box", "black_stained_glass", "black_terracotta", "black_wool", "blackstone", "blast_furnace", "blue_concrete", "blue_concrete_powder", "blue_glazed_terracotta", "blue_ice", "blue_shulker_box", "blue_stained_glass", "blue_terracotta", "blue_wool", "bone_block", "bookshelf", "brain_coral_block", "bricks", "brown_concrete", "brown_concrete_powder", "brown_glazed_terracotta", "brown_mushroom_block", "brown_shulker_box", "brown_stained_glass", "brown_terracotta", "brown_wool", "bubble_coral_block", "budding_amethyst", "calcite", "cartography_table", "carved_pumpkin", "chain_command_block", "cherry_leaves", "cherry_log", "cherry_planks", "cherry_wood", "chiseled_bookshelf", "chiseled_copper", "chiseled_deepslate", "chiseled_nether_bricks", "chiseled_polished_blackstone", "chiseled_quartz_block", "chiseled_red_sandstone", "chiseled_resin_bricks", "chiseled_sandstone", "chiseled_stone_bricks", "chiseled_tuff", "chiseled_tuff_bricks", "chorus_flower", "clay", "coal_block", "coal_ore", "coarse_dirt", "cobbled_deepslate", "cobblestone", "command_block", "copper_block", "copper_bulb", "copper_grate", "copper_ore", "cracked_deepslate_bricks", "cracked_deepslate_tiles", "cracked_nether_bricks", "cracked_polished_blackstone_bricks", "cracked_stone_bricks", "crafter", "crafting_table", "creaking_heart", "crimson_hyphae", "crimson_nylium", "crimson_planks", "crimson_stem", "crying_obsidian", "cut_copper", "cut_red_sandstone", "cut_sandstone", "cyan_concrete", "cyan_concrete_powder", "cyan_glazed_terracotta", "cyan_shulker_box", "cyan_stained_glass", "cyan_terracotta", "cyan_wool", "dark_oak_leaves", "dark_oak_log", "dark_oak_planks", "dark_oak_wood", "dark_prismarine", "dead_brain_coral_block", "dead_bubble_coral_block", "dead_fire_coral_block", "dead_horn_coral_block", "dead_tube_coral_block", "deepslate", "deepslate_bricks", "deepslate_coal_ore", "deepslate_copper_ore", "deepslate_diamond_ore", "deepslate_emerald_ore", "deepslate_gold_ore", "deepslate_iron_ore", "deepslate_lapis_ore", "deepslate_redstone_ore", "deepslate_tiles", "diamond_block", "diamond_ore", "diorite", "dirt", "dispenser", "dried_kelp_block", "dripstone_block", "dropper", "emerald_block", "emerald_ore", "end_stone", "end_stone_bricks", "exposed_chiseled_copper", "exposed_copper", "exposed_copper_bulb", "exposed_copper_grate", "exposed_cut_copper", "fire_coral_block", "fletching_table", "flowering_azalea_leaves", "frosted_ice", "furnace", "gilded_blackstone", "glass", "glowstone", "gold_block", "gold_ore", "granite", "grass_block", "gravel", "gray_concrete", "gray_concrete_powder", "gray_glazed_terracotta", "gray_shulker_box", "gray_stained_glass", "gray_terracotta", "gray_wool", "green_concrete", "green_concrete_powder", "green_glazed_terracotta", "green_shulker_box", "green_stained_glass", "green_terracotta", "green_wool", "hay_block", "honeycomb_block", "horn_coral_block", "ice", "infested_chiseled_stone_bricks", "infested_cobblestone", "infested_cracked_stone_bricks", "infested_deepslate", "infested_mossy_stone_bricks", "infested_stone", "infested_stone_bricks", "iron_block", "iron_ore", "jack_o_lantern", "jigsaw", "jukebox", "jungle_leaves", "jungle_log", "jungle_planks", "jungle_wood", "lapis_block", "lapis_ore", "light_blue_concrete", "light_blue_concrete_powder", "light_blue_glazed_terracotta", "light_blue_shulker_box", "light_blue_stained_glass", "light_blue_terracotta", "light_blue_wool", "light_gray_concrete", "light_gray_concrete_powder", "light_gray_glazed_terracotta", "light_gray_shulker_box", "light_gray_stained_glass", "light_gray_terracotta", "light_gray_wool", "lime_concrete", "lime_concrete_powder", "lime_glazed_terracotta", "lime_shulker_box", "lime_stained_glass", "lime_terracotta", "lime_wool", "lodestone", "loom", "magenta_concrete", "magenta_concrete_powder", "magenta_glazed_terracotta", "magenta_shulker_box", "magenta_stained_glass", "magenta_terracotta", "magenta_wool", "magma_block", "mangrove_leaves", "mangrove_log", "mangrove_planks", "mangrove_roots", "mangrove_wood", "melon", "moss_block", "mossy_cobblestone", "mossy_stone_bricks", "mud_bricks", "muddy_mangrove_roots", "mushroom_stem", "mycelium", "nether_bricks", "nether_gold_ore", "nether_quartz_ore", "nether_wart_block", "netherite_block", "netherrack", "note_block", "oak_leaves", "oak_log", "oak_planks", "oak_wood", "observer", "obsidian", "ochre_froglight", "orange_concrete", "orange_concrete_powder", "orange_glazed_terracotta", "orange_shulker_box", "orange_stained_glass", "orange_terracotta", "orange_wool", "oxidized_chiseled_copper", "oxidized_copper", "oxidized_copper_bulb", "oxidized_copper_grate", "oxidized_cut_copper", "packed_ice", "packed_mud", "pale_moss_block", "pale_oak_leaves", "pale_oak_log", "pale_oak_planks", "pale_oak_wood", "pearlescent_froglight", "pink_concrete", "pink_concrete_powder", "pink_glazed_terracotta", "pink_shulker_box", "pink_stained_glass", "pink_terracotta", "pink_wool", "podzol", "polished_andesite", "polished_basalt", "polished_blackstone", "polished_blackstone_bricks", "polished_deepslate", "polished_diorite", "polished_granite", "polished_tuff", "prismarine", "prismarine_bricks", "pumpkin", "purple_concrete", "purple_concrete_powder", "purple_glazed_terracotta", "purple_shulker_box", "purple_stained_glass", "purple_terracotta", "purple_wool", "purpur_block", "purpur_pillar", "quartz_block", "quartz_bricks", "quartz_pillar", "raw_copper_block", "raw_gold_block", "raw_iron_block", "red_concrete", "red_concrete_powder", "red_glazed_terracotta", "red_mushroom_block", "red_nether_bricks", "red_sand", "red_sandstone", "red_shulker_box", "red_stained_glass", "red_terracotta", "red_wool", "redstone_block", "redstone_lamp", "redstone_ore", "reinforced_deepslate", "repeating_command_block", "resin_block", "resin_bricks", "respawn_anchor", "rooted_dirt", "sand", "sandstone", "sculk", "sculk_catalyst", "sea_lantern", "shroomlight", "shulker_box", "slime_block", "smithing_table", "smoker", "smooth_basalt", "smooth_quartz", "smooth_red_sandstone", "smooth_sandstone", "smooth_stone", "snow_block", "soul_soil", "spawner", "sponge", "spruce_leaves", "spruce_log", "spruce_planks", "spruce_wood", "stone", "stone_bricks", "stripped_acacia_log", "stripped_acacia_wood", "stripped_bamboo_block", "stripped_birch_log", "stripped_birch_wood", "stripped_cherry_log", "stripped_cherry_wood", "stripped_crimson_hyphae", "stripped_crimson_stem", "stripped_dark_oak_log", "stripped_dark_oak_wood", "stripped_jungle_log", "stripped_jungle_wood", "stripped_mangrove_log", "stripped_mangrove_wood", "stripped_oak_log", "stripped_oak_wood", "stripped_pale_oak_log", "stripped_pale_oak_wood", "stripped_spruce_log", "stripped_spruce_wood", "stripped_warped_hyphae", "stripped_warped_stem", "structure_block", "suspicious_gravel", "suspicious_sand", "target", "terracotta", "test_block", "test_instance_block", "tinted_glass", "tnt", "trial_spawner", "tube_coral_block", "tuff", "tuff_bricks", "vault", "verdant_froglight", "warped_hyphae", "warped_nylium", "warped_planks", "warped_stem", "warped_wart_block", "waxed_chiseled_copper", "waxed_copper_block", "waxed_copper_bulb", "waxed_copper_grate", "waxed_cut_copper", "waxed_exposed_chiseled_copper", "waxed_exposed_copper", "waxed_exposed_copper_bulb", "waxed_exposed_copper_grate", "waxed_exposed_cut_copper", "waxed_oxidized_chiseled_copper", "waxed_oxidized_copper", "waxed_oxidized_copper_bulb", "waxed_oxidized_copper_grate", "waxed_oxidized_cut_copper", "waxed_weathered_chiseled_copper", "waxed_weathered_copper", "waxed_weathered_copper_bulb", "waxed_weathered_copper_grate", "waxed_weathered_cut_copper", "weathered_chiseled_copper", "weathered_copper", "weathered_copper_bulb", "weathered_copper_grate", "weathered_cut_copper", "wet_sponge", "white_concrete", "white_concrete_powder", "white_glazed_terracotta", "white_shulker_box", "white_stained_glass", "white_terracotta", "white_wool", "yellow_concrete", "yellow_concrete_powder", "yellow_glazed_terracotta", "yellow_shulker_box", "yellow_stained_glass", "yellow_terracotta", "yellow_wool"], legacyBlocks: { "0:0": "minecraft:air", "1:0": "minecraft:stone", "1:1": "minecraft:granite", "1:2": "minecraft:polished_granite", "1:3": "minecraft:diorite", "1:4": "minecraft:polished_diorite", "1:5": "minecraft:andesite", "1:6": "minecraft:polished_andesite", "2:0": "minecraft:grass_block[snowy=false]", "3:0": "minecraft:dirt", "3:1": "minecraft:coarse_dirt", "3:2": "minecraft:podzol[snowy=false]", "4:0": "minecraft:cobblestone", "5:0": "minecraft:oak_planks", "5:1": "minecraft:spruce_planks", "5:2": "minecraft:birch_planks", "5:3": "minecraft:jungle_planks", "5:4": "minecraft:acacia_planks", "5:5": "minecraft:dark_oak_planks", "6:0": "minecraft:oak_sapling[stage=0]", "6:1": "minecraft:spruce_sapling[stage=0]", "6:2": "minecraft:birch_sapling[stage=0]", "6:3": "minecraft:jungle_sapling[stage=0]", "6:4": "minecraft:acacia_sapling[stage=0]", "6:5": "minecraft:dark_oak_sapling[stage=0]", "6:8": "minecraft:oak_sapling[stage=1]", "6:9": "minecraft:spruce_sapling[stage=1]", "6:10": "minecraft:birch_sapling[stage=1]", "6:11": "minecraft:jungle_sapling[stage=1]", "6:12": "minecraft:acacia_sapling[stage=1]", "6:13": "minecraft:dark_oak_sapling[stage=1]", "7:0": "minecraft:bedrock", "8:0": "minecraft:water[level=0]", "8:1": "minecraft:water[level=1]", "8:2": "minecraft:water[level=2]", "8:3": "minecraft:water[level=3]", "8:4": "minecraft:water[level=4]", "8:5": "minecraft:water[level=5]", "8:6": "minecraft:water[level=6]", "8:7": "minecraft:water[level=7]", "8:8": "minecraft:water[level=8]", "8:9": "minecraft:water[level=9]", "8:10": "minecraft:water[level=10]", "8:11": "minecraft:water[level=11]", "8:12": "minecraft:water[level=12]", "8:13": "minecraft:water[level=13]", "8:14": "minecraft:water[level=14]", "8:15": "minecraft:water[level=15]", "9:0": "minecraft:water[level=0]", "9:1": "minecraft:water[level=1]", "9:2": "minecraft:water[level=2]", "9:3": "minecraft:water[level=3]", "9:4": "minecraft:water[level=4]", "9:5": "minecraft:water[level=5]", "9:6": "minecraft:water[level=6]", "9:7": "minecraft:water[level=7]", "9:8": "minecraft:water[level=8]", "9:9": "minecraft:water[level=9]", "9:10": "minecraft:water[level=10]", "9:11": "minecraft:water[level=11]", "9:12": "minecraft:water[level=12]", "9:13": "minecraft:water[level=13]", "9:14": "minecraft:water[level=14]", "9:15": "minecraft:water[level=15]", "10:0": "minecraft:lava[level=0]", "10:1": "minecraft:lava[level=1]", "10:2": "minecraft:lava[level=2]", "10:3": "minecraft:lava[level=3]", "10:4": "minecraft:lava[level=4]", "10:5": "minecraft:lava[level=5]", "10:6": "minecraft:lava[level=6]", "10:7": "minecraft:lava[level=7]", "10:8": "minecraft:lava[level=8]", "10:9": "minecraft:lava[level=9]", "10:10": "minecraft:lava[level=10]", "10:11": "minecraft:lava[level=11]", "10:12": "minecraft:lava[level=12]", "10:13": "minecraft:lava[level=13]", "10:14": "minecraft:lava[level=14]", "10:15": "minecraft:lava[level=15]", "11:0": "minecraft:lava[level=0]", "11:1": "minecraft:lava[level=1]", "11:2": "minecraft:lava[level=2]", "11:3": "minecraft:lava[level=3]", "11:4": "minecraft:lava[level=4]", "11:5": "minecraft:lava[level=5]", "11:6": "minecraft:lava[level=6]", "11:7": "minecraft:lava[level=7]", "11:8": "minecraft:lava[level=8]", "11:9": "minecraft:lava[level=9]", "11:10": "minecraft:lava[level=10]", "11:11": "minecraft:lava[level=11]", "11:12": "minecraft:lava[level=12]", "11:13": "minecraft:lava[level=13]", "11:14": "minecraft:lava[level=14]", "11:15": "minecraft:lava[level=15]", "12:0": "minecraft:sand", "12:1": "minecraft:red_sand", "13:0": "minecraft:gravel", "14:0": "minecraft:gold_ore", "15:0": "minecraft:iron_ore", "16:0": "minecraft:coal_ore", "17:0": "minecraft:oak_log[axis=y]", "17:1": "minecraft:spruce_log[axis=y]", "17:2": "minecraft:birch_log[axis=y]", "17:3": "minecraft:jungle_log[axis=y]", "17:4": "minecraft:oak_log[axis=x]", "17:5": "minecraft:spruce_log[axis=x]", "17:6": "minecraft:birch_log[axis=x]", "17:7": "minecraft:jungle_log[axis=x]", "17:8": "minecraft:oak_log[axis=z]", "17:9": "minecraft:spruce_log[axis=z]", "17:10": "minecraft:birch_log[axis=z]", "17:11": "minecraft:jungle_log[axis=z]", "17:12": "minecraft:oak_wood", "17:13": "minecraft:spruce_wood", "17:14": "minecraft:birch_wood", "17:15": "minecraft:jungle_wood", "18:0": "minecraft:oak_leaves[persistent=false,distance=1]", "18:1": "minecraft:spruce_leaves[persistent=false,distance=1]", "18:2": "minecraft:birch_leaves[persistent=false,distance=1]", "18:3": "minecraft:jungle_leaves[persistent=false,distance=1]", "18:4": "minecraft:oak_leaves[persistent=true,distance=1]", "18:5": "minecraft:spruce_leaves[persistent=true,distance=1]", "18:6": "minecraft:birch_leaves[persistent=true,distance=1]", "18:7": "minecraft:jungle_leaves[persistent=true,distance=1]", "18:8": "minecraft:oak_leaves[persistent=false,distance=1]", "18:9": "minecraft:spruce_leaves[persistent=false,distance=1]", "18:10": "minecraft:birch_leaves[persistent=false,distance=1]", "18:11": "minecraft:jungle_leaves[persistent=false,distance=1]", "18:12": "minecraft:oak_leaves[persistent=true,distance=1]", "18:13": "minecraft:spruce_leaves[persistent=true,distance=1]", "18:14": "minecraft:birch_leaves[persistent=true,distance=1]", "18:15": "minecraft:jungle_leaves[persistent=true,distance=1]", "19:0": "minecraft:sponge", "19:1": "minecraft:wet_sponge", "20:0": "minecraft:glass", "21:0": "minecraft:lapis_ore", "22:0": "minecraft:lapis_block", "23:0": "minecraft:dispenser[triggered=false,facing=down]", "23:1": "minecraft:dispenser[triggered=false,facing=up]", "23:2": "minecraft:dispenser[triggered=false,facing=north]", "23:3": "minecraft:dispenser[triggered=false,facing=south]", "23:4": "minecraft:dispenser[triggered=false,facing=west]", "23:5": "minecraft:dispenser[triggered=false,facing=east]", "23:8": "minecraft:dispenser[triggered=true,facing=down]", "23:9": "minecraft:dispenser[triggered=true,facing=up]", "23:10": "minecraft:dispenser[triggered=true,facing=north]", "23:11": "minecraft:dispenser[triggered=true,facing=south]", "23:12": "minecraft:dispenser[triggered=true,facing=west]", "23:13": "minecraft:dispenser[triggered=true,facing=east]", "24:0": "minecraft:sandstone", "24:1": "minecraft:chiseled_sandstone", "24:2": "minecraft:cut_sandstone", "25:0": "minecraft:note_block", "26:0": "minecraft:red_bed[part=foot,facing=south,occupied=false]", "26:1": "minecraft:red_bed[part=foot,facing=west,occupied=false]", "26:2": "minecraft:red_bed[part=foot,facing=north,occupied=false]", "26:3": "minecraft:red_bed[part=foot,facing=east,occupied=false]", "26:4": "minecraft:red_bed[part=foot,facing=south,occupied=true]", "26:5": "minecraft:red_bed[part=foot,facing=west,occupied=true]", "26:6": "minecraft:red_bed[part=foot,facing=north,occupied=true]", "26:7": "minecraft:red_bed[part=foot,facing=east,occupied=true]", "26:8": "minecraft:red_bed[part=head,facing=south,occupied=false]", "26:9": "minecraft:red_bed[part=head,facing=west,occupied=false]", "26:10": "minecraft:red_bed[part=head,facing=north,occupied=false]", "26:11": "minecraft:red_bed[part=head,facing=east,occupied=false]", "26:12": "minecraft:red_bed[part=head,facing=south,occupied=true]", "26:13": "minecraft:red_bed[part=head,facing=west,occupied=true]", "26:14": "minecraft:red_bed[part=head,facing=north,occupied=true]", "26:15": "minecraft:red_bed[part=head,facing=east,occupied=true]", "27:0": "minecraft:powered_rail[shape=north_south,powered=false]", "27:1": "minecraft:powered_rail[shape=east_west,powered=false]", "27:2": "minecraft:powered_rail[shape=ascending_east,powered=false]", "27:3": "minecraft:powered_rail[shape=ascending_west,powered=false]", "27:4": "minecraft:powered_rail[shape=ascending_north,powered=false]", "27:5": "minecraft:powered_rail[shape=ascending_south,powered=false]", "27:8": "minecraft:powered_rail[shape=north_south,powered=true]", "27:9": "minecraft:powered_rail[shape=east_west,powered=true]", "27:10": "minecraft:powered_rail[shape=ascending_east,powered=true]", "27:11": "minecraft:powered_rail[shape=ascending_west,powered=true]", "27:12": "minecraft:powered_rail[shape=ascending_north,powered=true]", "27:13": "minecraft:powered_rail[shape=ascending_south,powered=true]", "28:0": "minecraft:detector_rail[shape=north_south,powered=false]", "28:1": "minecraft:detector_rail[shape=east_west,powered=false]", "28:2": "minecraft:detector_rail[shape=ascending_east,powered=false]", "28:3": "minecraft:detector_rail[shape=ascending_west,powered=false]", "28:4": "minecraft:detector_rail[shape=ascending_north,powered=false]", "28:5": "minecraft:detector_rail[shape=ascending_south,powered=false]", "28:8": "minecraft:detector_rail[shape=north_south,powered=true]", "28:9": "minecraft:detector_rail[shape=east_west,powered=true]", "28:10": "minecraft:detector_rail[shape=ascending_east,powered=true]", "28:11": "minecraft:detector_rail[shape=ascending_west,powered=true]", "28:12": "minecraft:detector_rail[shape=ascending_north,powered=true]", "28:13": "minecraft:detector_rail[shape=ascending_south,powered=true]", "29:0": "minecraft:sticky_piston[facing=down,extended=false]", "29:1": "minecraft:sticky_piston[facing=up,extended=false]", "29:2": "minecraft:sticky_piston[facing=north,extended=false]", "29:3": "minecraft:sticky_piston[facing=south,extended=false]", "29:4": "minecraft:sticky_piston[facing=west,extended=false]", "29:5": "minecraft:sticky_piston[facing=east,extended=false]", "29:8": "minecraft:sticky_piston[facing=down,extended=true]", "29:9": "minecraft:sticky_piston[facing=up,extended=true]", "29:10": "minecraft:sticky_piston[facing=north,extended=true]", "29:11": "minecraft:sticky_piston[facing=south,extended=true]", "29:12": "minecraft:sticky_piston[facing=west,extended=true]", "29:13": "minecraft:sticky_piston[facing=east,extended=true]", "30:0": "minecraft:cobweb", "31:0": "minecraft:dead_bush", "31:1": "minecraft:grass", "31:2": "minecraft:fern", "32:0": "minecraft:dead_bush", "33:0": "minecraft:piston[facing=down,extended=false]", "33:1": "minecraft:piston[facing=up,extended=false]", "33:2": "minecraft:piston[facing=north,extended=false]", "33:3": "minecraft:piston[facing=south,extended=false]", "33:4": "minecraft:piston[facing=west,extended=false]", "33:5": "minecraft:piston[facing=east,extended=false]", "33:8": "minecraft:piston[facing=down,extended=true]", "33:9": "minecraft:piston[facing=up,extended=true]", "33:10": "minecraft:piston[facing=north,extended=true]", "33:11": "minecraft:piston[facing=south,extended=true]", "33:12": "minecraft:piston[facing=west,extended=true]", "33:13": "minecraft:piston[facing=east,extended=true]", "34:0": "minecraft:piston_head[short=false,facing=down,type=normal]", "34:1": "minecraft:piston_head[short=false,facing=up,type=normal]", "34:2": "minecraft:piston_head[short=false,facing=north,type=normal]", "34:3": "minecraft:piston_head[short=false,facing=south,type=normal]", "34:4": "minecraft:piston_head[short=false,facing=west,type=normal]", "34:5": "minecraft:piston_head[short=false,facing=east,type=normal]", "34:8": "minecraft:piston_head[short=false,facing=down,type=sticky]", "34:9": "minecraft:piston_head[short=false,facing=up,type=sticky]", "34:10": "minecraft:piston_head[short=false,facing=north,type=sticky]", "34:11": "minecraft:piston_head[short=false,facing=south,type=sticky]", "34:12": "minecraft:piston_head[short=false,facing=west,type=sticky]", "34:13": "minecraft:piston_head[short=false,facing=east,type=sticky]", "35:0": "minecraft:white_wool", "35:1": "minecraft:orange_wool", "35:2": "minecraft:magenta_wool", "35:3": "minecraft:light_blue_wool", "35:4": "minecraft:yellow_wool", "35:5": "minecraft:lime_wool", "35:6": "minecraft:pink_wool", "35:7": "minecraft:gray_wool", "35:8": "minecraft:light_gray_wool", "35:9": "minecraft:cyan_wool", "35:10": "minecraft:purple_wool", "35:11": "minecraft:blue_wool", "35:12": "minecraft:brown_wool", "35:13": "minecraft:green_wool", "35:14": "minecraft:red_wool", "35:15": "minecraft:black_wool", "36:0": "minecraft:moving_piston[facing=down,type=normal]", "36:1": "minecraft:moving_piston[facing=up,type=normal]", "36:2": "minecraft:moving_piston[facing=north,type=normal]", "36:3": "minecraft:moving_piston[facing=south,type=normal]", "36:4": "minecraft:moving_piston[facing=west,type=normal]", "36:5": "minecraft:moving_piston[facing=east,type=normal]", "36:8": "minecraft:moving_piston[facing=down,type=sticky]", "36:9": "minecraft:moving_piston[facing=up,type=sticky]", "36:10": "minecraft:moving_piston[facing=north,type=sticky]", "36:11": "minecraft:moving_piston[facing=south,type=sticky]", "36:12": "minecraft:moving_piston[facing=west,type=sticky]", "36:13": "minecraft:moving_piston[facing=east,type=sticky]", "37:0": "minecraft:dandelion", "38:0": "minecraft:poppy", "38:1": "minecraft:blue_orchid", "38:2": "minecraft:allium", "38:3": "minecraft:azure_bluet", "38:4": "minecraft:red_tulip", "38:5": "minecraft:orange_tulip", "38:6": "minecraft:white_tulip", "38:7": "minecraft:pink_tulip", "38:8": "minecraft:oxeye_daisy", "39:0": "minecraft:brown_mushroom", "40:0": "minecraft:red_mushroom", "41:0": "minecraft:gold_block", "42:0": "minecraft:iron_block", "43:0": "minecraft:stone_slab[type=double]", "43:1": "minecraft:sandstone_slab[type=double]", "43:2": "minecraft:petrified_oak_slab[type=double]", "43:3": "minecraft:cobblestone_slab[type=double]", "43:4": "minecraft:brick_slab[type=double]", "43:5": "minecraft:stone_brick_slab[type=double]", "43:6": "minecraft:nether_brick_slab[type=double]", "43:7": "minecraft:quartz_slab[type=double]", "43:8": "minecraft:smooth_stone", "43:9": "minecraft:smooth_sandstone", "43:10": "minecraft:petrified_oak_slab[type=double]", "43:11": "minecraft:cobblestone_slab[type=double]", "43:12": "minecraft:brick_slab[type=double]", "43:13": "minecraft:stone_brick_slab[type=double]", "43:14": "minecraft:nether_brick_slab[type=double]", "43:15": "minecraft:smooth_quartz", "44:0": "minecraft:stone_slab[type=bottom]", "44:1": "minecraft:sandstone_slab[type=bottom]", "44:2": "minecraft:petrified_oak_slab[type=bottom]", "44:3": "minecraft:cobblestone_slab[type=bottom]", "44:4": "minecraft:brick_slab[type=bottom]", "44:5": "minecraft:stone_brick_slab[type=bottom]", "44:6": "minecraft:nether_brick_slab[type=bottom]", "44:7": "minecraft:quartz_slab[type=bottom]", "44:8": "minecraft:stone_slab[type=top]", "44:9": "minecraft:sandstone_slab[type=top]", "44:10": "minecraft:petrified_oak_slab[type=top]", "44:11": "minecraft:cobblestone_slab[type=top]", "44:12": "minecraft:brick_slab[type=top]", "44:13": "minecraft:stone_brick_slab[type=top]", "44:14": "minecraft:nether_brick_slab[type=top]", "44:15": "minecraft:quartz_slab[type=top]", "45:0": "minecraft:bricks", "46:0": "minecraft:tnt[unstable=false]", "46:1": "minecraft:tnt[unstable=true]", "47:0": "minecraft:bookshelf", "48:0": "minecraft:mossy_cobblestone", "49:0": "minecraft:obsidian", "50:1": "minecraft:wall_torch[facing=east]", "50:2": "minecraft:wall_torch[facing=west]", "50:3": "minecraft:wall_torch[facing=south]", "50:4": "minecraft:wall_torch[facing=north]", "50:5": "minecraft:torch", "51:0": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=0]", "51:1": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=1]", "51:2": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=2]", "51:3": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=3]", "51:4": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=4]", "51:5": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=5]", "51:6": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=6]", "51:7": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=7]", "51:8": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=8]", "51:9": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=9]", "51:10": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=10]", "51:11": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=11]", "51:12": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=12]", "51:13": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=13]", "51:14": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=14]", "51:15": "minecraft:fire[east=false,south=false,north=false,west=false,up=false,age=15]", "52:0": "minecraft:spawner", "53:0": "minecraft:oak_stairs[half=bottom,shape=outer_right,facing=east]", "53:1": "minecraft:oak_stairs[half=bottom,shape=outer_right,facing=west]", "53:2": "minecraft:oak_stairs[half=bottom,shape=outer_right,facing=south]", "53:3": "minecraft:oak_stairs[half=bottom,shape=outer_right,facing=north]", "53:4": "minecraft:oak_stairs[half=top,shape=outer_right,facing=east]", "53:5": "minecraft:oak_stairs[half=top,shape=outer_right,facing=west]", "53:6": "minecraft:oak_stairs[half=top,shape=outer_right,facing=south]", "53:7": "minecraft:oak_stairs[half=top,shape=outer_right,facing=north]", "54:2": "minecraft:chest[facing=north,type=single]", "54:3": "minecraft:chest[facing=south,type=single]", "54:4": "minecraft:chest[facing=west,type=single]", "54:5": "minecraft:chest[facing=east,type=single]", "55:0": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=0]", "55:1": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=1]", "55:2": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=2]", "55:3": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=3]", "55:4": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=4]", "55:5": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=5]", "55:6": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=6]", "55:7": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=7]", "55:8": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=8]", "55:9": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=9]", "55:10": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=10]", "55:11": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=11]", "55:12": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=12]", "55:13": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=13]", "55:14": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=14]", "55:15": "minecraft:redstone_wire[east=none,south=none,north=none,west=none,power=15]", "56:0": "minecraft:diamond_ore", "57:0": "minecraft:diamond_block", "58:0": "minecraft:crafting_table", "59:0": "minecraft:wheat[age=0]", "59:1": "minecraft:wheat[age=1]", "59:2": "minecraft:wheat[age=2]", "59:3": "minecraft:wheat[age=3]", "59:4": "minecraft:wheat[age=4]", "59:5": "minecraft:wheat[age=5]", "59:6": "minecraft:wheat[age=6]", "59:7": "minecraft:wheat[age=7]", "60:0": "minecraft:farmland[moisture=0]", "60:1": "minecraft:farmland[moisture=1]", "60:2": "minecraft:farmland[moisture=2]", "60:3": "minecraft:farmland[moisture=3]", "60:4": "minecraft:farmland[moisture=4]", "60:5": "minecraft:farmland[moisture=5]", "60:6": "minecraft:farmland[moisture=6]", "60:7": "minecraft:farmland[moisture=7]", "61:2": "minecraft:furnace[facing=north,lit=false]", "61:3": "minecraft:furnace[facing=south,lit=false]", "61:4": "minecraft:furnace[facing=west,lit=false]", "61:5": "minecraft:furnace[facing=east,lit=false]", "62:2": "minecraft:furnace[facing=north,lit=true]", "62:3": "minecraft:furnace[facing=south,lit=true]", "62:4": "minecraft:furnace[facing=west,lit=true]", "62:5": "minecraft:furnace[facing=east,lit=true]", "63:0": "minecraft:sign[rotation=0]", "63:1": "minecraft:sign[rotation=1]", "63:2": "minecraft:sign[rotation=2]", "63:3": "minecraft:sign[rotation=3]", "63:4": "minecraft:sign[rotation=4]", "63:5": "minecraft:sign[rotation=5]", "63:6": "minecraft:sign[rotation=6]", "63:7": "minecraft:sign[rotation=7]", "63:8": "minecraft:sign[rotation=8]", "63:9": "minecraft:sign[rotation=9]", "63:10": "minecraft:sign[rotation=10]", "63:11": "minecraft:sign[rotation=11]", "63:12": "minecraft:sign[rotation=12]", "63:13": "minecraft:sign[rotation=13]", "63:14": "minecraft:sign[rotation=14]", "63:15": "minecraft:sign[rotation=15]", "64:0": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "64:1": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "64:2": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "64:3": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "64:4": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "64:5": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "64:6": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "64:7": "minecraft:oak_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "64:8": "minecraft:oak_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "64:9": "minecraft:oak_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "64:10": "minecraft:oak_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "64:11": "minecraft:oak_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "65:2": "minecraft:ladder[facing=north]", "65:3": "minecraft:ladder[facing=south]", "65:4": "minecraft:ladder[facing=west]", "65:5": "minecraft:ladder[facing=east]", "66:0": "minecraft:rail[shape=north_south]", "66:1": "minecraft:rail[shape=east_west]", "66:2": "minecraft:rail[shape=ascending_east]", "66:3": "minecraft:rail[shape=ascending_west]", "66:4": "minecraft:rail[shape=ascending_north]", "66:5": "minecraft:rail[shape=ascending_south]", "66:6": "minecraft:rail[shape=south_east]", "66:7": "minecraft:rail[shape=south_west]", "66:8": "minecraft:rail[shape=north_west]", "66:9": "minecraft:rail[shape=north_east]", "67:0": "minecraft:cobblestone_stairs[half=bottom,shape=straight,facing=east]", "67:1": "minecraft:cobblestone_stairs[half=bottom,shape=straight,facing=west]", "67:2": "minecraft:cobblestone_stairs[half=bottom,shape=straight,facing=south]", "67:3": "minecraft:cobblestone_stairs[half=bottom,shape=straight,facing=north]", "67:4": "minecraft:cobblestone_stairs[half=top,shape=straight,facing=east]", "67:5": "minecraft:cobblestone_stairs[half=top,shape=straight,facing=west]", "67:6": "minecraft:cobblestone_stairs[half=top,shape=straight,facing=south]", "67:7": "minecraft:cobblestone_stairs[half=top,shape=straight,facing=north]", "68:2": "minecraft:wall_sign[facing=north]", "68:3": "minecraft:wall_sign[facing=south]", "68:4": "minecraft:wall_sign[facing=west]", "68:5": "minecraft:wall_sign[facing=east]", "69:0": "minecraft:lever[powered=false,facing=north,face=ceiling]", "69:1": "minecraft:lever[powered=false,facing=east,face=wall]", "69:2": "minecraft:lever[powered=false,facing=west,face=wall]", "69:3": "minecraft:lever[powered=false,facing=south,face=wall]", "69:4": "minecraft:lever[powered=false,facing=north,face=wall]", "69:5": "minecraft:lever[powered=false,facing=east,face=floor]", "69:6": "minecraft:lever[powered=false,facing=north,face=floor]", "69:7": "minecraft:lever[powered=false,facing=east,face=ceiling]", "69:8": "minecraft:lever[powered=true,facing=north,face=ceiling]", "69:9": "minecraft:lever[powered=true,facing=east,face=wall]", "69:10": "minecraft:lever[powered=true,facing=west,face=wall]", "69:11": "minecraft:lever[powered=true,facing=south,face=wall]", "69:12": "minecraft:lever[powered=true,facing=north,face=wall]", "69:13": "minecraft:lever[powered=true,facing=east,face=floor]", "69:14": "minecraft:lever[powered=true,facing=north,face=floor]", "69:15": "minecraft:lever[powered=true,facing=east,face=ceiling]", "70:0": "minecraft:stone_pressure_plate[powered=false]", "70:1": "minecraft:stone_pressure_plate[powered=true]", "71:0": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "71:1": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "71:2": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "71:3": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "71:4": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "71:5": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "71:6": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "71:7": "minecraft:iron_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "71:8": "minecraft:iron_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "71:9": "minecraft:iron_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "71:10": "minecraft:iron_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "71:11": "minecraft:iron_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "72:0": "minecraft:oak_pressure_plate[powered=false]", "72:1": "minecraft:oak_pressure_plate[powered=true]", "73:0": "minecraft:redstone_ore[lit=false]", "74:0": "minecraft:redstone_ore[lit=true]", "75:1": "minecraft:redstone_wall_torch[facing=east,lit=false]", "75:2": "minecraft:redstone_wall_torch[facing=west,lit=false]", "75:3": "minecraft:redstone_wall_torch[facing=south,lit=false]", "75:4": "minecraft:redstone_wall_torch[facing=north,lit=false]", "75:5": "minecraft:redstone_torch[lit=false]", "76:1": "minecraft:redstone_wall_torch[facing=east,lit=true]", "76:2": "minecraft:redstone_wall_torch[facing=west,lit=true]", "76:3": "minecraft:redstone_wall_torch[facing=south,lit=true]", "76:4": "minecraft:redstone_wall_torch[facing=north,lit=true]", "76:5": "minecraft:redstone_torch[lit=true]", "77:0": "minecraft:stone_button[powered=false,facing=east,face=ceiling]", "77:1": "minecraft:stone_button[powered=false,facing=east,face=wall]", "77:2": "minecraft:stone_button[powered=false,facing=west,face=wall]", "77:3": "minecraft:stone_button[powered=false,facing=south,face=wall]", "77:4": "minecraft:stone_button[powered=false,facing=north,face=wall]", "77:5": "minecraft:stone_button[powered=false,facing=east,face=floor]", "77:8": "minecraft:stone_button[powered=true,facing=south,face=ceiling]", "77:9": "minecraft:stone_button[powered=true,facing=east,face=wall]", "77:10": "minecraft:stone_button[powered=true,facing=west,face=wall]", "77:11": "minecraft:stone_button[powered=true,facing=south,face=wall]", "77:12": "minecraft:stone_button[powered=true,facing=north,face=wall]", "77:13": "minecraft:stone_button[powered=true,facing=south,face=floor]", "78:0": "minecraft:snow[layers=1]", "78:1": "minecraft:snow[layers=2]", "78:2": "minecraft:snow[layers=3]", "78:3": "minecraft:snow[layers=4]", "78:4": "minecraft:snow[layers=5]", "78:5": "minecraft:snow[layers=6]", "78:6": "minecraft:snow[layers=7]", "78:7": "minecraft:snow[layers=8]", "79:0": "minecraft:ice", "80:0": "minecraft:snow_block", "81:0": "minecraft:cactus[age=0]", "81:1": "minecraft:cactus[age=1]", "81:2": "minecraft:cactus[age=2]", "81:3": "minecraft:cactus[age=3]", "81:4": "minecraft:cactus[age=4]", "81:5": "minecraft:cactus[age=5]", "81:6": "minecraft:cactus[age=6]", "81:7": "minecraft:cactus[age=7]", "81:8": "minecraft:cactus[age=8]", "81:9": "minecraft:cactus[age=9]", "81:10": "minecraft:cactus[age=10]", "81:11": "minecraft:cactus[age=11]", "81:12": "minecraft:cactus[age=12]", "81:13": "minecraft:cactus[age=13]", "81:14": "minecraft:cactus[age=14]", "81:15": "minecraft:cactus[age=15]", "82:0": "minecraft:clay", "83:0": "minecraft:sugar_cane[age=0]", "83:1": "minecraft:sugar_cane[age=1]", "83:2": "minecraft:sugar_cane[age=2]", "83:3": "minecraft:sugar_cane[age=3]", "83:4": "minecraft:sugar_cane[age=4]", "83:5": "minecraft:sugar_cane[age=5]", "83:6": "minecraft:sugar_cane[age=6]", "83:7": "minecraft:sugar_cane[age=7]", "83:8": "minecraft:sugar_cane[age=8]", "83:9": "minecraft:sugar_cane[age=9]", "83:10": "minecraft:sugar_cane[age=10]", "83:11": "minecraft:sugar_cane[age=11]", "83:12": "minecraft:sugar_cane[age=12]", "83:13": "minecraft:sugar_cane[age=13]", "83:14": "minecraft:sugar_cane[age=14]", "83:15": "minecraft:sugar_cane[age=15]", "84:0": "minecraft:jukebox[has_record=false]", "84:1": "minecraft:jukebox[has_record=true]", "85:0": "minecraft:oak_fence[east=false,south=false,north=false,west=false]", "86:0": "minecraft:carved_pumpkin[facing=south]", "86:1": "minecraft:carved_pumpkin[facing=west]", "86:2": "minecraft:carved_pumpkin[facing=north]", "86:3": "minecraft:carved_pumpkin[facing=east]", "87:0": "minecraft:netherrack", "88:0": "minecraft:soul_sand", "89:0": "minecraft:glowstone", "90:1": "minecraft:nether_portal[axis=x]", "90:2": "minecraft:nether_portal[axis=z]", "91:0": "minecraft:jack_o_lantern[facing=south]", "91:1": "minecraft:jack_o_lantern[facing=west]", "91:2": "minecraft:jack_o_lantern[facing=north]", "91:3": "minecraft:jack_o_lantern[facing=east]", "92:0": "minecraft:cake[bites=0]", "92:1": "minecraft:cake[bites=1]", "92:2": "minecraft:cake[bites=2]", "92:3": "minecraft:cake[bites=3]", "92:4": "minecraft:cake[bites=4]", "92:5": "minecraft:cake[bites=5]", "92:6": "minecraft:cake[bites=6]", "93:0": "minecraft:repeater[delay=1,facing=south,locked=false,powered=false]", "93:1": "minecraft:repeater[delay=1,facing=west,locked=false,powered=false]", "93:2": "minecraft:repeater[delay=1,facing=north,locked=false,powered=false]", "93:3": "minecraft:repeater[delay=1,facing=east,locked=false,powered=false]", "93:4": "minecraft:repeater[delay=2,facing=south,locked=false,powered=false]", "93:5": "minecraft:repeater[delay=2,facing=west,locked=false,powered=false]", "93:6": "minecraft:repeater[delay=2,facing=north,locked=false,powered=false]", "93:7": "minecraft:repeater[delay=2,facing=east,locked=false,powered=false]", "93:8": "minecraft:repeater[delay=3,facing=south,locked=false,powered=false]", "93:9": "minecraft:repeater[delay=3,facing=west,locked=false,powered=false]", "93:10": "minecraft:repeater[delay=3,facing=north,locked=false,powered=false]", "93:11": "minecraft:repeater[delay=3,facing=east,locked=false,powered=false]", "93:12": "minecraft:repeater[delay=4,facing=south,locked=false,powered=false]", "93:13": "minecraft:repeater[delay=4,facing=west,locked=false,powered=false]", "93:14": "minecraft:repeater[delay=4,facing=north,locked=false,powered=false]", "93:15": "minecraft:repeater[delay=4,facing=east,locked=false,powered=false]", "94:0": "minecraft:repeater[delay=1,facing=south,locked=false,powered=true]", "94:1": "minecraft:repeater[delay=1,facing=west,locked=false,powered=true]", "94:2": "minecraft:repeater[delay=1,facing=north,locked=false,powered=true]", "94:3": "minecraft:repeater[delay=1,facing=east,locked=false,powered=true]", "94:4": "minecraft:repeater[delay=2,facing=south,locked=false,powered=true]", "94:5": "minecraft:repeater[delay=2,facing=west,locked=false,powered=true]", "94:6": "minecraft:repeater[delay=2,facing=north,locked=false,powered=true]", "94:7": "minecraft:repeater[delay=2,facing=east,locked=false,powered=true]", "94:8": "minecraft:repeater[delay=3,facing=south,locked=false,powered=true]", "94:9": "minecraft:repeater[delay=3,facing=west,locked=false,powered=true]", "94:10": "minecraft:repeater[delay=3,facing=north,locked=false,powered=true]", "94:11": "minecraft:repeater[delay=3,facing=east,locked=false,powered=true]", "94:12": "minecraft:repeater[delay=4,facing=south,locked=false,powered=true]", "94:13": "minecraft:repeater[delay=4,facing=west,locked=false,powered=true]", "94:14": "minecraft:repeater[delay=4,facing=north,locked=false,powered=true]", "94:15": "minecraft:repeater[delay=4,facing=east,locked=false,powered=true]", "95:0": "minecraft:white_stained_glass", "95:1": "minecraft:orange_stained_glass", "95:2": "minecraft:magenta_stained_glass", "95:3": "minecraft:light_blue_stained_glass", "95:4": "minecraft:yellow_stained_glass", "95:5": "minecraft:lime_stained_glass", "95:6": "minecraft:pink_stained_glass", "95:7": "minecraft:gray_stained_glass", "95:8": "minecraft:light_gray_stained_glass", "95:9": "minecraft:cyan_stained_glass", "95:10": "minecraft:purple_stained_glass", "95:11": "minecraft:blue_stained_glass", "95:12": "minecraft:brown_stained_glass", "95:13": "minecraft:green_stained_glass", "95:14": "minecraft:red_stained_glass", "95:15": "minecraft:black_stained_glass", "96:0": "minecraft:oak_trapdoor[half=bottom,facing=north,open=false,powered=false]", "96:1": "minecraft:oak_trapdoor[half=bottom,facing=south,open=false,powered=false]", "96:2": "minecraft:oak_trapdoor[half=bottom,facing=west,open=false,powered=false]", "96:3": "minecraft:oak_trapdoor[half=bottom,facing=east,open=false,powered=false]", "96:4": "minecraft:oak_trapdoor[half=bottom,facing=north,open=true,powered=true]", "96:5": "minecraft:oak_trapdoor[half=bottom,facing=south,open=true,powered=true]", "96:6": "minecraft:oak_trapdoor[half=bottom,facing=west,open=true,powered=true]", "96:7": "minecraft:oak_trapdoor[half=bottom,facing=east,open=true,powered=true]", "96:8": "minecraft:oak_trapdoor[half=top,facing=north,open=false,powered=false]", "96:9": "minecraft:oak_trapdoor[half=top,facing=south,open=false,powered=false]", "96:10": "minecraft:oak_trapdoor[half=top,facing=west,open=false,powered=false]", "96:11": "minecraft:oak_trapdoor[half=top,facing=east,open=false,powered=false]", "96:12": "minecraft:oak_trapdoor[half=top,facing=north,open=true,powered=true]", "96:13": "minecraft:oak_trapdoor[half=top,facing=south,open=true,powered=true]", "96:14": "minecraft:oak_trapdoor[half=top,facing=west,open=true,powered=true]", "96:15": "minecraft:oak_trapdoor[half=top,facing=east,open=true,powered=true]", "97:0": "minecraft:infested_stone", "97:1": "minecraft:infested_cobblestone", "97:2": "minecraft:infested_stone_bricks", "97:3": "minecraft:infested_mossy_stone_bricks", "97:4": "minecraft:infested_cracked_stone_bricks", "97:5": "minecraft:infested_chiseled_stone_bricks", "98:0": "minecraft:stone_bricks", "98:1": "minecraft:mossy_stone_bricks", "98:2": "minecraft:cracked_stone_bricks", "98:3": "minecraft:chiseled_stone_bricks", "99:0": "minecraft:brown_mushroom_block[north=false,east=false,south=false,west=false,up=false,down=false]", "99:1": "minecraft:brown_mushroom_block[north=true,east=false,south=false,west=true,up=true,down=false]", "99:2": "minecraft:brown_mushroom_block[north=true,east=false,south=false,west=false,up=true,down=false]", "99:3": "minecraft:brown_mushroom_block[north=true,east=true,south=false,west=false,up=true,down=false]", "99:4": "minecraft:brown_mushroom_block[north=false,east=false,south=false,west=true,up=true,down=false]", "99:5": "minecraft:brown_mushroom_block[north=false,east=false,south=false,west=false,up=true,down=false]", "99:6": "minecraft:brown_mushroom_block[north=false,east=true,south=false,west=false,up=true,down=false]", "99:7": "minecraft:brown_mushroom_block[north=false,east=false,south=true,west=true,up=true,down=false]", "99:8": "minecraft:brown_mushroom_block[north=false,east=false,south=true,west=false,up=true,down=false]", "99:9": "minecraft:brown_mushroom_block[north=false,east=true,south=true,west=false,up=true,down=false]", "99:10": "minecraft:mushroom_stem[north=true,east=true,south=true,west=true,up=false,down=false]", "99:14": "minecraft:brown_mushroom_block[north=true,east=true,south=true,west=true,up=true,down=true]", "99:15": "minecraft:mushroom_stem[north=true,east=true,south=true,west=true,up=true,down=true]", "100:0": "minecraft:red_mushroom_block[north=false,east=false,south=false,west=false,up=false,down=false]", "100:1": "minecraft:red_mushroom_block[north=true,east=false,south=false,west=true,up=true,down=false]", "100:2": "minecraft:red_mushroom_block[north=true,east=false,south=false,west=false,up=true,down=false]", "100:3": "minecraft:red_mushroom_block[north=true,east=true,south=false,west=false,up=true,down=false]", "100:4": "minecraft:red_mushroom_block[north=false,east=false,south=false,west=true,up=true,down=false]", "100:5": "minecraft:red_mushroom_block[north=false,east=false,south=false,west=false,up=true,down=false]", "100:6": "minecraft:red_mushroom_block[north=false,east=true,south=false,west=false,up=true,down=false]", "100:7": "minecraft:red_mushroom_block[north=false,east=false,south=true,west=true,up=true,down=false]", "100:8": "minecraft:red_mushroom_block[north=false,east=false,south=true,west=false,up=true,down=false]", "100:9": "minecraft:red_mushroom_block[north=false,east=true,south=true,west=false,up=true,down=false]", "100:10": "minecraft:mushroom_stem[north=true,east=true,south=true,west=true,up=false,down=false]", "100:14": "minecraft:red_mushroom_block[north=true,east=true,south=true,west=true,up=true,down=true]", "100:15": "minecraft:mushroom_stem[north=true,east=true,south=true,west=true,up=true,down=true]", "101:0": "minecraft:iron_bars[east=false,south=false,north=false,west=false]", "102:0": "minecraft:glass_pane[east=false,south=false,north=false,west=false]", "103:0": "minecraft:melon", "104:0": "minecraft:pumpkin_stem[age=0]", "104:1": "minecraft:pumpkin_stem[age=1]", "104:2": "minecraft:pumpkin_stem[age=2]", "104:3": "minecraft:pumpkin_stem[age=3]", "104:4": "minecraft:pumpkin_stem[age=4]", "104:5": "minecraft:pumpkin_stem[age=5]", "104:6": "minecraft:pumpkin_stem[age=6]", "104:7": "minecraft:pumpkin_stem[age=7]", "105:0": "minecraft:melon_stem[age=0]", "105:1": "minecraft:melon_stem[age=1]", "105:2": "minecraft:melon_stem[age=2]", "105:3": "minecraft:melon_stem[age=3]", "105:4": "minecraft:melon_stem[age=4]", "105:5": "minecraft:melon_stem[age=5]", "105:6": "minecraft:melon_stem[age=6]", "105:7": "minecraft:melon_stem[age=7]", "106:0": "minecraft:vine[east=false,south=false,north=false,west=false,up=false]", "106:1": "minecraft:vine[east=false,south=true,north=false,west=false,up=false]", "106:2": "minecraft:vine[east=false,south=false,north=false,west=true,up=false]", "106:3": "minecraft:vine[east=false,south=true,north=false,west=true,up=false]", "106:4": "minecraft:vine[east=false,south=false,north=true,west=false,up=false]", "106:5": "minecraft:vine[east=false,south=true,north=true,west=false,up=false]", "106:6": "minecraft:vine[east=false,south=false,north=true,west=true,up=false]", "106:7": "minecraft:vine[east=false,south=true,north=true,west=true,up=false]", "106:8": "minecraft:vine[east=true,south=false,north=false,west=false,up=false]", "106:9": "minecraft:vine[east=true,south=true,north=false,west=false,up=false]", "106:10": "minecraft:vine[east=true,south=false,north=false,west=true,up=false]", "106:11": "minecraft:vine[east=true,south=true,north=false,west=true,up=false]", "106:12": "minecraft:vine[east=true,south=false,north=true,west=false,up=false]", "106:13": "minecraft:vine[east=true,south=true,north=true,west=false,up=false]", "106:14": "minecraft:vine[east=true,south=false,north=true,west=true,up=false]", "106:15": "minecraft:vine[east=true,south=true,north=true,west=true,up=false]", "107:0": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "107:1": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "107:2": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "107:3": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "107:4": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "107:5": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "107:6": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "107:7": "minecraft:oak_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "107:8": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "107:9": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "107:10": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "107:11": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "107:12": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "107:13": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "107:14": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "107:15": "minecraft:oak_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "108:0": "minecraft:brick_stairs[half=bottom,shape=straight,facing=east]", "108:1": "minecraft:brick_stairs[half=bottom,shape=straight,facing=west]", "108:2": "minecraft:brick_stairs[half=bottom,shape=straight,facing=south]", "108:3": "minecraft:brick_stairs[half=bottom,shape=straight,facing=north]", "108:4": "minecraft:brick_stairs[half=top,shape=straight,facing=east]", "108:5": "minecraft:brick_stairs[half=top,shape=straight,facing=west]", "108:6": "minecraft:brick_stairs[half=top,shape=straight,facing=south]", "108:7": "minecraft:brick_stairs[half=top,shape=straight,facing=north]", "109:0": "minecraft:stone_brick_stairs[half=bottom,shape=straight,facing=east]", "109:1": "minecraft:stone_brick_stairs[half=bottom,shape=straight,facing=west]", "109:2": "minecraft:stone_brick_stairs[half=bottom,shape=straight,facing=south]", "109:3": "minecraft:stone_brick_stairs[half=bottom,shape=straight,facing=north]", "109:4": "minecraft:stone_brick_stairs[half=top,shape=straight,facing=east]", "109:5": "minecraft:stone_brick_stairs[half=top,shape=straight,facing=west]", "109:6": "minecraft:stone_brick_stairs[half=top,shape=straight,facing=south]", "109:7": "minecraft:stone_brick_stairs[half=top,shape=straight,facing=north]", "110:0": "minecraft:mycelium[snowy=false]", "111:0": "minecraft:lily_pad", "112:0": "minecraft:nether_bricks", "113:0": "minecraft:nether_brick_fence[east=false,south=false,north=false,west=false]", "114:0": "minecraft:nether_brick_stairs[half=bottom,shape=straight,facing=east]", "114:1": "minecraft:nether_brick_stairs[half=bottom,shape=straight,facing=west]", "114:2": "minecraft:nether_brick_stairs[half=bottom,shape=straight,facing=south]", "114:3": "minecraft:nether_brick_stairs[half=bottom,shape=straight,facing=north]", "114:4": "minecraft:nether_brick_stairs[half=top,shape=straight,facing=east]", "114:5": "minecraft:nether_brick_stairs[half=top,shape=straight,facing=west]", "114:6": "minecraft:nether_brick_stairs[half=top,shape=straight,facing=south]", "114:7": "minecraft:nether_brick_stairs[half=top,shape=straight,facing=north]", "115:0": "minecraft:nether_wart[age=0]", "115:1": "minecraft:nether_wart[age=1]", "115:2": "minecraft:nether_wart[age=2]", "115:3": "minecraft:nether_wart[age=3]", "116:0": "minecraft:enchanting_table", "117:0": "minecraft:brewing_stand[has_bottle_0=false,has_bottle_1=false,has_bottle_2=false]", "117:1": "minecraft:brewing_stand[has_bottle_0=true,has_bottle_1=false,has_bottle_2=false]", "117:2": "minecraft:brewing_stand[has_bottle_0=false,has_bottle_1=true,has_bottle_2=false]", "117:3": "minecraft:brewing_stand[has_bottle_0=true,has_bottle_1=true,has_bottle_2=false]", "117:4": "minecraft:brewing_stand[has_bottle_0=false,has_bottle_1=false,has_bottle_2=true]", "117:5": "minecraft:brewing_stand[has_bottle_0=true,has_bottle_1=false,has_bottle_2=true]", "117:6": "minecraft:brewing_stand[has_bottle_0=false,has_bottle_1=true,has_bottle_2=true]", "117:7": "minecraft:brewing_stand[has_bottle_0=true,has_bottle_1=true,has_bottle_2=true]", "118:0": "minecraft:cauldron[level=0]", "118:1": "minecraft:cauldron[level=1]", "118:2": "minecraft:cauldron[level=2]", "118:3": "minecraft:cauldron[level=3]", "119:0": "minecraft:end_portal", "120:0": "minecraft:end_portal_frame[eye=false,facing=south]", "120:1": "minecraft:end_portal_frame[eye=false,facing=west]", "120:2": "minecraft:end_portal_frame[eye=false,facing=north]", "120:3": "minecraft:end_portal_frame[eye=false,facing=east]", "120:4": "minecraft:end_portal_frame[eye=true,facing=south]", "120:5": "minecraft:end_portal_frame[eye=true,facing=west]", "120:6": "minecraft:end_portal_frame[eye=true,facing=north]", "120:7": "minecraft:end_portal_frame[eye=true,facing=east]", "121:0": "minecraft:end_stone", "122:0": "minecraft:dragon_egg", "123:0": "minecraft:redstone_lamp[lit=false]", "124:0": "minecraft:redstone_lamp[lit=true]", "125:0": "minecraft:oak_slab[type=double]", "125:1": "minecraft:spruce_slab[type=double]", "125:2": "minecraft:birch_slab[type=double]", "125:3": "minecraft:jungle_slab[type=double]", "125:4": "minecraft:acacia_slab[type=double]", "125:5": "minecraft:dark_oak_slab[type=double]", "126:0": "minecraft:oak_slab[type=bottom]", "126:1": "minecraft:spruce_slab[type=bottom]", "126:2": "minecraft:birch_slab[type=bottom]", "126:3": "minecraft:jungle_slab[type=bottom]", "126:4": "minecraft:acacia_slab[type=bottom]", "126:5": "minecraft:dark_oak_slab[type=bottom]", "126:8": "minecraft:oak_slab[type=top]", "126:9": "minecraft:spruce_slab[type=top]", "126:10": "minecraft:birch_slab[type=top]", "126:11": "minecraft:jungle_slab[type=top]", "126:12": "minecraft:acacia_slab[type=top]", "126:13": "minecraft:dark_oak_slab[type=top]", "127:0": "minecraft:cocoa[facing=south,age=0]", "127:1": "minecraft:cocoa[facing=west,age=0]", "127:2": "minecraft:cocoa[facing=north,age=0]", "127:3": "minecraft:cocoa[facing=east,age=0]", "127:4": "minecraft:cocoa[facing=south,age=1]", "127:5": "minecraft:cocoa[facing=west,age=1]", "127:6": "minecraft:cocoa[facing=north,age=1]", "127:7": "minecraft:cocoa[facing=east,age=1]", "127:8": "minecraft:cocoa[facing=south,age=2]", "127:9": "minecraft:cocoa[facing=west,age=2]", "127:10": "minecraft:cocoa[facing=north,age=2]", "127:11": "minecraft:cocoa[facing=east,age=2]", "128:0": "minecraft:sandstone_stairs[half=bottom,shape=straight,facing=east]", "128:1": "minecraft:sandstone_stairs[half=bottom,shape=straight,facing=west]", "128:2": "minecraft:sandstone_stairs[half=bottom,shape=straight,facing=south]", "128:3": "minecraft:sandstone_stairs[half=bottom,shape=straight,facing=north]", "128:4": "minecraft:sandstone_stairs[half=top,shape=straight,facing=east]", "128:5": "minecraft:sandstone_stairs[half=top,shape=straight,facing=west]", "128:6": "minecraft:sandstone_stairs[half=top,shape=straight,facing=south]", "128:7": "minecraft:sandstone_stairs[half=top,shape=straight,facing=north]", "129:0": "minecraft:emerald_ore", "130:2": "minecraft:ender_chest[facing=north]", "130:3": "minecraft:ender_chest[facing=south]", "130:4": "minecraft:ender_chest[facing=west]", "130:5": "minecraft:ender_chest[facing=east]", "131:0": "minecraft:tripwire_hook[powered=false,attached=false,facing=south]", "131:1": "minecraft:tripwire_hook[powered=false,attached=false,facing=west]", "131:2": "minecraft:tripwire_hook[powered=false,attached=false,facing=north]", "131:3": "minecraft:tripwire_hook[powered=false,attached=false,facing=east]", "131:4": "minecraft:tripwire_hook[powered=false,attached=true,facing=south]", "131:5": "minecraft:tripwire_hook[powered=false,attached=true,facing=west]", "131:6": "minecraft:tripwire_hook[powered=false,attached=true,facing=north]", "131:7": "minecraft:tripwire_hook[powered=false,attached=true,facing=east]", "131:8": "minecraft:tripwire_hook[powered=true,attached=false,facing=south]", "131:9": "minecraft:tripwire_hook[powered=true,attached=false,facing=west]", "131:10": "minecraft:tripwire_hook[powered=true,attached=false,facing=north]", "131:11": "minecraft:tripwire_hook[powered=true,attached=false,facing=east]", "131:12": "minecraft:tripwire_hook[powered=true,attached=true,facing=south]", "131:13": "minecraft:tripwire_hook[powered=true,attached=true,facing=west]", "131:14": "minecraft:tripwire_hook[powered=true,attached=true,facing=north]", "131:15": "minecraft:tripwire_hook[powered=true,attached=true,facing=east]", "132:0": "minecraft:tripwire[disarmed=false,east=false,powered=false,south=false,north=false,west=false,attached=false]", "132:1": "minecraft:tripwire[disarmed=false,east=false,powered=true,south=false,north=false,west=false,attached=false]", "132:4": "minecraft:tripwire[disarmed=false,east=false,powered=false,south=false,north=false,west=false,attached=true]", "132:5": "minecraft:tripwire[disarmed=false,east=false,powered=true,south=false,north=false,west=false,attached=true]", "132:8": "minecraft:tripwire[disarmed=true,east=false,powered=false,south=false,north=false,west=false,attached=false]", "132:9": "minecraft:tripwire[disarmed=true,east=false,powered=true,south=false,north=false,west=false,attached=false]", "132:12": "minecraft:tripwire[disarmed=true,east=false,powered=false,south=false,north=false,west=false,attached=true]", "132:13": "minecraft:tripwire[disarmed=true,east=false,powered=true,south=false,north=false,west=false,attached=true]", "133:0": "minecraft:emerald_block", "134:0": "minecraft:spruce_stairs[half=bottom,shape=straight,facing=east]", "134:1": "minecraft:spruce_stairs[half=bottom,shape=straight,facing=west]", "134:2": "minecraft:spruce_stairs[half=bottom,shape=straight,facing=south]", "134:3": "minecraft:spruce_stairs[half=bottom,shape=straight,facing=north]", "134:4": "minecraft:spruce_stairs[half=top,shape=straight,facing=east]", "134:5": "minecraft:spruce_stairs[half=top,shape=straight,facing=west]", "134:6": "minecraft:spruce_stairs[half=top,shape=straight,facing=south]", "134:7": "minecraft:spruce_stairs[half=top,shape=straight,facing=north]", "135:0": "minecraft:birch_stairs[half=bottom,shape=straight,facing=east]", "135:1": "minecraft:birch_stairs[half=bottom,shape=straight,facing=west]", "135:2": "minecraft:birch_stairs[half=bottom,shape=straight,facing=south]", "135:3": "minecraft:birch_stairs[half=bottom,shape=straight,facing=north]", "135:4": "minecraft:birch_stairs[half=top,shape=straight,facing=east]", "135:5": "minecraft:birch_stairs[half=top,shape=straight,facing=west]", "135:6": "minecraft:birch_stairs[half=top,shape=straight,facing=south]", "135:7": "minecraft:birch_stairs[half=top,shape=straight,facing=north]", "136:0": "minecraft:jungle_stairs[half=bottom,shape=straight,facing=east]", "136:1": "minecraft:jungle_stairs[half=bottom,shape=straight,facing=west]", "136:2": "minecraft:jungle_stairs[half=bottom,shape=straight,facing=south]", "136:3": "minecraft:jungle_stairs[half=bottom,shape=straight,facing=north]", "136:4": "minecraft:jungle_stairs[half=top,shape=straight,facing=east]", "136:5": "minecraft:jungle_stairs[half=top,shape=straight,facing=west]", "136:6": "minecraft:jungle_stairs[half=top,shape=straight,facing=south]", "136:7": "minecraft:jungle_stairs[half=top,shape=straight,facing=north]", "137:0": "minecraft:command_block[conditional=false,facing=down]", "137:1": "minecraft:command_block[conditional=false,facing=up]", "137:2": "minecraft:command_block[conditional=false,facing=north]", "137:3": "minecraft:command_block[conditional=false,facing=south]", "137:4": "minecraft:command_block[conditional=false,facing=west]", "137:5": "minecraft:command_block[conditional=false,facing=east]", "137:8": "minecraft:command_block[conditional=true,facing=down]", "137:9": "minecraft:command_block[conditional=true,facing=up]", "137:10": "minecraft:command_block[conditional=true,facing=north]", "137:11": "minecraft:command_block[conditional=true,facing=south]", "137:12": "minecraft:command_block[conditional=true,facing=west]", "137:13": "minecraft:command_block[conditional=true,facing=east]", "138:0": "minecraft:beacon", "139:0": "minecraft:cobblestone_wall[east=false,south=false,north=false,west=false,up=false]", "139:1": "minecraft:mossy_cobblestone_wall[east=false,south=false,north=false,west=false,up=false]", "140:0": "minecraft:flower_pot", "140:1": "minecraft:potted_poppy", "140:2": "minecraft:potted_dandelion", "140:3": "minecraft:potted_oak_sapling", "140:4": "minecraft:potted_spruce_sapling", "140:5": "minecraft:potted_birch_sapling", "140:6": "minecraft:potted_jungle_sapling", "140:7": "minecraft:potted_red_mushroom", "140:8": "minecraft:potted_brown_mushroom", "140:9": "minecraft:potted_cactus", "140:10": "minecraft:potted_dead_bush", "140:11": "minecraft:potted_fern", "140:12": "minecraft:potted_acacia_sapling", "140:13": "minecraft:potted_dark_oak_sapling", "140:14": "minecraft:potted_blue_orchid", "140:15": "minecraft:potted_allium", "141:0": "minecraft:carrots[age=0]", "141:1": "minecraft:carrots[age=1]", "141:2": "minecraft:carrots[age=2]", "141:3": "minecraft:carrots[age=3]", "141:4": "minecraft:carrots[age=4]", "141:5": "minecraft:carrots[age=5]", "141:6": "minecraft:carrots[age=6]", "141:7": "minecraft:carrots[age=7]", "142:0": "minecraft:potatoes[age=0]", "142:1": "minecraft:potatoes[age=1]", "142:2": "minecraft:potatoes[age=2]", "142:3": "minecraft:potatoes[age=3]", "142:4": "minecraft:potatoes[age=4]", "142:5": "minecraft:potatoes[age=5]", "142:6": "minecraft:potatoes[age=6]", "142:7": "minecraft:potatoes[age=7]", "143:0": "minecraft:oak_button[powered=false,facing=east,face=ceiling]", "143:1": "minecraft:oak_button[powered=false,facing=east,face=wall]", "143:2": "minecraft:oak_button[powered=false,facing=west,face=wall]", "143:3": "minecraft:oak_button[powered=false,facing=south,face=wall]", "143:4": "minecraft:oak_button[powered=false,facing=north,face=wall]", "143:5": "minecraft:oak_button[powered=false,facing=east,face=floor]", "143:8": "minecraft:oak_button[powered=true,facing=south,face=ceiling]", "143:9": "minecraft:oak_button[powered=true,facing=east,face=wall]", "143:10": "minecraft:oak_button[powered=true,facing=west,face=wall]", "143:11": "minecraft:oak_button[powered=true,facing=south,face=wall]", "143:12": "minecraft:oak_button[powered=true,facing=north,face=wall]", "143:13": "minecraft:oak_button[powered=true,facing=south,face=floor]", "144:0": "minecraft:skeleton_skull[rotation=0]", "144:1": "minecraft:skeleton_skull[rotation=4]", "144:2": "minecraft:skeleton_wall_skull[facing=north]", "144:3": "minecraft:skeleton_wall_skull[facing=south]", "144:4": "minecraft:skeleton_wall_skull[facing=west]", "144:5": "minecraft:skeleton_wall_skull[facing=east]", "144:8": "minecraft:skeleton_skull[rotation=8]", "144:9": "minecraft:skeleton_skull[rotation=12]", "144:10": "minecraft:skeleton_wall_skull[facing=north]", "144:11": "minecraft:skeleton_wall_skull[facing=south]", "144:12": "minecraft:skeleton_wall_skull[facing=west]", "144:13": "minecraft:skeleton_wall_skull[facing=east]", "145:0": "minecraft:anvil[facing=south]", "145:1": "minecraft:anvil[facing=west]", "145:2": "minecraft:anvil[facing=north]", "145:3": "minecraft:anvil[facing=east]", "145:4": "minecraft:chipped_anvil[facing=south]", "145:5": "minecraft:chipped_anvil[facing=west]", "145:6": "minecraft:chipped_anvil[facing=north]", "145:7": "minecraft:chipped_anvil[facing=east]", "145:8": "minecraft:damaged_anvil[facing=south]", "145:9": "minecraft:damaged_anvil[facing=west]", "145:10": "minecraft:damaged_anvil[facing=north]", "145:11": "minecraft:damaged_anvil[facing=east]", "146:2": "minecraft:trapped_chest[facing=north,type=single]", "146:3": "minecraft:trapped_chest[facing=south,type=single]", "146:4": "minecraft:trapped_chest[facing=west,type=single]", "146:5": "minecraft:trapped_chest[facing=east,type=single]", "147:0": "minecraft:light_weighted_pressure_plate[power=0]", "147:1": "minecraft:light_weighted_pressure_plate[power=1]", "147:2": "minecraft:light_weighted_pressure_plate[power=2]", "147:3": "minecraft:light_weighted_pressure_plate[power=3]", "147:4": "minecraft:light_weighted_pressure_plate[power=4]", "147:5": "minecraft:light_weighted_pressure_plate[power=5]", "147:6": "minecraft:light_weighted_pressure_plate[power=6]", "147:7": "minecraft:light_weighted_pressure_plate[power=7]", "147:8": "minecraft:light_weighted_pressure_plate[power=8]", "147:9": "minecraft:light_weighted_pressure_plate[power=9]", "147:10": "minecraft:light_weighted_pressure_plate[power=10]", "147:11": "minecraft:light_weighted_pressure_plate[power=11]", "147:12": "minecraft:light_weighted_pressure_plate[power=12]", "147:13": "minecraft:light_weighted_pressure_plate[power=13]", "147:14": "minecraft:light_weighted_pressure_plate[power=14]", "147:15": "minecraft:light_weighted_pressure_plate[power=15]", "148:0": "minecraft:heavy_weighted_pressure_plate[power=0]", "148:1": "minecraft:heavy_weighted_pressure_plate[power=1]", "148:2": "minecraft:heavy_weighted_pressure_plate[power=2]", "148:3": "minecraft:heavy_weighted_pressure_plate[power=3]", "148:4": "minecraft:heavy_weighted_pressure_plate[power=4]", "148:5": "minecraft:heavy_weighted_pressure_plate[power=5]", "148:6": "minecraft:heavy_weighted_pressure_plate[power=6]", "148:7": "minecraft:heavy_weighted_pressure_plate[power=7]", "148:8": "minecraft:heavy_weighted_pressure_plate[power=8]", "148:9": "minecraft:heavy_weighted_pressure_plate[power=9]", "148:10": "minecraft:heavy_weighted_pressure_plate[power=10]", "148:11": "minecraft:heavy_weighted_pressure_plate[power=11]", "148:12": "minecraft:heavy_weighted_pressure_plate[power=12]", "148:13": "minecraft:heavy_weighted_pressure_plate[power=13]", "148:14": "minecraft:heavy_weighted_pressure_plate[power=14]", "148:15": "minecraft:heavy_weighted_pressure_plate[power=15]", "149:0": "minecraft:comparator[mode=compare,powered=false,facing=south]", "149:1": "minecraft:comparator[mode=compare,powered=false,facing=west]", "149:2": "minecraft:comparator[mode=compare,powered=false,facing=north]", "149:3": "minecraft:comparator[mode=compare,powered=false,facing=east]", "149:4": "minecraft:comparator[mode=subtract,powered=false,facing=south]", "149:5": "minecraft:comparator[mode=subtract,powered=false,facing=west]", "149:6": "minecraft:comparator[mode=subtract,powered=false,facing=north]", "149:7": "minecraft:comparator[mode=subtract,powered=false,facing=east]", "149:8": "minecraft:comparator[mode=compare,powered=false,facing=south]", "149:9": "minecraft:comparator[mode=compare,powered=false,facing=west]", "149:10": "minecraft:comparator[mode=compare,powered=false,facing=north]", "149:11": "minecraft:comparator[mode=compare,powered=false,facing=east]", "149:12": "minecraft:comparator[mode=subtract,powered=false,facing=south]", "149:13": "minecraft:comparator[mode=subtract,powered=false,facing=west]", "149:14": "minecraft:comparator[mode=subtract,powered=false,facing=north]", "149:15": "minecraft:comparator[mode=subtract,powered=false,facing=east]", "150:0": "minecraft:comparator[mode=compare,powered=true,facing=south]", "150:1": "minecraft:comparator[mode=compare,powered=true,facing=west]", "150:2": "minecraft:comparator[mode=compare,powered=true,facing=north]", "150:3": "minecraft:comparator[mode=compare,powered=true,facing=east]", "150:4": "minecraft:comparator[mode=subtract,powered=true,facing=south]", "150:5": "minecraft:comparator[mode=subtract,powered=true,facing=west]", "150:6": "minecraft:comparator[mode=subtract,powered=true,facing=north]", "150:7": "minecraft:comparator[mode=subtract,powered=true,facing=east]", "150:8": "minecraft:comparator[mode=compare,powered=true,facing=south]", "150:9": "minecraft:comparator[mode=compare,powered=true,facing=west]", "150:10": "minecraft:comparator[mode=compare,powered=true,facing=north]", "150:11": "minecraft:comparator[mode=compare,powered=true,facing=east]", "150:12": "minecraft:comparator[mode=subtract,powered=true,facing=south]", "150:13": "minecraft:comparator[mode=subtract,powered=true,facing=west]", "150:14": "minecraft:comparator[mode=subtract,powered=true,facing=north]", "150:15": "minecraft:comparator[mode=subtract,powered=true,facing=east]", "151:0": "minecraft:daylight_detector[inverted=false,power=0]", "151:1": "minecraft:daylight_detector[inverted=false,power=1]", "151:2": "minecraft:daylight_detector[inverted=false,power=2]", "151:3": "minecraft:daylight_detector[inverted=false,power=3]", "151:4": "minecraft:daylight_detector[inverted=false,power=4]", "151:5": "minecraft:daylight_detector[inverted=false,power=5]", "151:6": "minecraft:daylight_detector[inverted=false,power=6]", "151:7": "minecraft:daylight_detector[inverted=false,power=7]", "151:8": "minecraft:daylight_detector[inverted=false,power=8]", "151:9": "minecraft:daylight_detector[inverted=false,power=9]", "151:10": "minecraft:daylight_detector[inverted=false,power=10]", "151:11": "minecraft:daylight_detector[inverted=false,power=11]", "151:12": "minecraft:daylight_detector[inverted=false,power=12]", "151:13": "minecraft:daylight_detector[inverted=false,power=13]", "151:14": "minecraft:daylight_detector[inverted=false,power=14]", "151:15": "minecraft:daylight_detector[inverted=false,power=15]", "152:0": "minecraft:redstone_block", "153:0": "minecraft:nether_quartz_ore", "154:0": "minecraft:hopper[facing=down,enabled=true]", "154:2": "minecraft:hopper[facing=north,enabled=true]", "154:3": "minecraft:hopper[facing=south,enabled=true]", "154:4": "minecraft:hopper[facing=west,enabled=true]", "154:5": "minecraft:hopper[facing=east,enabled=true]", "154:8": "minecraft:hopper[facing=down,enabled=false]", "154:10": "minecraft:hopper[facing=north,enabled=false]", "154:11": "minecraft:hopper[facing=south,enabled=false]", "154:12": "minecraft:hopper[facing=west,enabled=false]", "154:13": "minecraft:hopper[facing=east,enabled=false]", "155:0": "minecraft:quartz_block", "155:1": "minecraft:chiseled_quartz_block", "155:2": "minecraft:quartz_pillar[axis=y]", "155:3": "minecraft:quartz_pillar[axis=x]", "155:4": "minecraft:quartz_pillar[axis=z]", "155:6": "minecraft:quartz_pillar[axis=x]", "155:10": "minecraft:quartz_pillar[axis=z]", "156:0": "minecraft:quartz_stairs[half=bottom,shape=straight,facing=east]", "156:1": "minecraft:quartz_stairs[half=bottom,shape=straight,facing=west]", "156:2": "minecraft:quartz_stairs[half=bottom,shape=straight,facing=south]", "156:3": "minecraft:quartz_stairs[half=bottom,shape=straight,facing=north]", "156:4": "minecraft:quartz_stairs[half=top,shape=straight,facing=east]", "156:5": "minecraft:quartz_stairs[half=top,shape=straight,facing=west]", "156:6": "minecraft:quartz_stairs[half=top,shape=straight,facing=south]", "156:7": "minecraft:quartz_stairs[half=top,shape=straight,facing=north]", "157:0": "minecraft:activator_rail[shape=north_south,powered=false]", "157:1": "minecraft:activator_rail[shape=east_west,powered=false]", "157:2": "minecraft:activator_rail[shape=ascending_east,powered=false]", "157:3": "minecraft:activator_rail[shape=ascending_west,powered=false]", "157:4": "minecraft:activator_rail[shape=ascending_north,powered=false]", "157:5": "minecraft:activator_rail[shape=ascending_south,powered=false]", "157:8": "minecraft:activator_rail[shape=north_south,powered=true]", "157:9": "minecraft:activator_rail[shape=east_west,powered=true]", "157:10": "minecraft:activator_rail[shape=ascending_east,powered=true]", "157:11": "minecraft:activator_rail[shape=ascending_west,powered=true]", "157:12": "minecraft:activator_rail[shape=ascending_north,powered=true]", "157:13": "minecraft:activator_rail[shape=ascending_south,powered=true]", "158:0": "minecraft:dropper[triggered=false,facing=down]", "158:1": "minecraft:dropper[triggered=false,facing=up]", "158:2": "minecraft:dropper[triggered=false,facing=north]", "158:3": "minecraft:dropper[triggered=false,facing=south]", "158:4": "minecraft:dropper[triggered=false,facing=west]", "158:5": "minecraft:dropper[triggered=false,facing=east]", "158:8": "minecraft:dropper[triggered=true,facing=down]", "158:9": "minecraft:dropper[triggered=true,facing=up]", "158:10": "minecraft:dropper[triggered=true,facing=north]", "158:11": "minecraft:dropper[triggered=true,facing=south]", "158:12": "minecraft:dropper[triggered=true,facing=west]", "158:13": "minecraft:dropper[triggered=true,facing=east]", "159:0": "minecraft:white_terracotta", "159:1": "minecraft:orange_terracotta", "159:2": "minecraft:magenta_terracotta", "159:3": "minecraft:light_blue_terracotta", "159:4": "minecraft:yellow_terracotta", "159:5": "minecraft:lime_terracotta", "159:6": "minecraft:pink_terracotta", "159:7": "minecraft:gray_terracotta", "159:8": "minecraft:light_gray_terracotta", "159:9": "minecraft:cyan_terracotta", "159:10": "minecraft:purple_terracotta", "159:11": "minecraft:blue_terracotta", "159:12": "minecraft:brown_terracotta", "159:13": "minecraft:green_terracotta", "159:14": "minecraft:red_terracotta", "159:15": "minecraft:black_terracotta", "160:0": "minecraft:white_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:1": "minecraft:orange_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:2": "minecraft:magenta_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:3": "minecraft:light_blue_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:4": "minecraft:yellow_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:5": "minecraft:lime_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:6": "minecraft:pink_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:7": "minecraft:gray_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:8": "minecraft:light_gray_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:9": "minecraft:cyan_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:10": "minecraft:purple_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:11": "minecraft:blue_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:12": "minecraft:brown_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:13": "minecraft:green_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:14": "minecraft:red_stained_glass_pane[east=false,south=false,north=false,west=false]", "160:15": "minecraft:black_stained_glass_pane[east=false,south=false,north=false,west=false]", "161:0": "minecraft:acacia_leaves[persistent=false,distance=1]", "161:1": "minecraft:dark_oak_leaves[persistent=false,distance=1]", "161:4": "minecraft:acacia_leaves[persistent=true,distance=1]", "161:5": "minecraft:dark_oak_leaves[persistent=true,distance=1]", "161:8": "minecraft:acacia_leaves[persistent=false,distance=1]", "161:9": "minecraft:dark_oak_leaves[persistent=false,distance=1]", "161:12": "minecraft:acacia_leaves[persistent=true,distance=1]", "161:13": "minecraft:dark_oak_leaves[persistent=true,distance=1]", "162:0": "minecraft:acacia_log[axis=y]", "162:1": "minecraft:dark_oak_log[axis=y]", "162:4": "minecraft:acacia_log[axis=x]", "162:5": "minecraft:dark_oak_log[axis=x]", "162:8": "minecraft:acacia_log[axis=z]", "162:9": "minecraft:dark_oak_log[axis=z]", "162:12": "minecraft:acacia_wood", "162:13": "minecraft:dark_oak_wood", "163:0": "minecraft:acacia_stairs[half=bottom,shape=straight,facing=east]", "163:1": "minecraft:acacia_stairs[half=bottom,shape=straight,facing=west]", "163:2": "minecraft:acacia_stairs[half=bottom,shape=straight,facing=south]", "163:3": "minecraft:acacia_stairs[half=bottom,shape=straight,facing=north]", "163:4": "minecraft:acacia_stairs[half=top,shape=straight,facing=east]", "163:5": "minecraft:acacia_stairs[half=top,shape=straight,facing=west]", "163:6": "minecraft:acacia_stairs[half=top,shape=straight,facing=south]", "163:7": "minecraft:acacia_stairs[half=top,shape=straight,facing=north]", "164:0": "minecraft:dark_oak_stairs[half=bottom,shape=straight,facing=east]", "164:1": "minecraft:dark_oak_stairs[half=bottom,shape=straight,facing=west]", "164:2": "minecraft:dark_oak_stairs[half=bottom,shape=straight,facing=south]", "164:3": "minecraft:dark_oak_stairs[half=bottom,shape=straight,facing=north]", "164:4": "minecraft:dark_oak_stairs[half=top,shape=straight,facing=east]", "164:5": "minecraft:dark_oak_stairs[half=top,shape=straight,facing=west]", "164:6": "minecraft:dark_oak_stairs[half=top,shape=straight,facing=south]", "164:7": "minecraft:dark_oak_stairs[half=top,shape=straight,facing=north]", "165:0": "minecraft:slime_block", "166:0": "minecraft:barrier", "167:0": "minecraft:iron_trapdoor[half=bottom,facing=north,open=false]", "167:1": "minecraft:iron_trapdoor[half=bottom,facing=south,open=false]", "167:2": "minecraft:iron_trapdoor[half=bottom,facing=west,open=false]", "167:3": "minecraft:iron_trapdoor[half=bottom,facing=east,open=false]", "167:4": "minecraft:iron_trapdoor[half=bottom,facing=north,open=true]", "167:5": "minecraft:iron_trapdoor[half=bottom,facing=south,open=true]", "167:6": "minecraft:iron_trapdoor[half=bottom,facing=west,open=true]", "167:7": "minecraft:iron_trapdoor[half=bottom,facing=east,open=true]", "167:8": "minecraft:iron_trapdoor[half=top,facing=north,open=false]", "167:9": "minecraft:iron_trapdoor[half=top,facing=south,open=false]", "167:10": "minecraft:iron_trapdoor[half=top,facing=west,open=false]", "167:11": "minecraft:iron_trapdoor[half=top,facing=east,open=false]", "167:12": "minecraft:iron_trapdoor[half=top,facing=north,open=true]", "167:13": "minecraft:iron_trapdoor[half=top,facing=south,open=true]", "167:14": "minecraft:iron_trapdoor[half=top,facing=west,open=true]", "167:15": "minecraft:iron_trapdoor[half=top,facing=east,open=true]", "168:0": "minecraft:prismarine", "168:1": "minecraft:prismarine_bricks", "168:2": "minecraft:dark_prismarine", "169:0": "minecraft:sea_lantern", "170:0": "minecraft:hay_block[axis=y]", "170:4": "minecraft:hay_block[axis=x]", "170:8": "minecraft:hay_block[axis=z]", "171:0": "minecraft:white_carpet", "171:1": "minecraft:orange_carpet", "171:2": "minecraft:magenta_carpet", "171:3": "minecraft:light_blue_carpet", "171:4": "minecraft:yellow_carpet", "171:5": "minecraft:lime_carpet", "171:6": "minecraft:pink_carpet", "171:7": "minecraft:gray_carpet", "171:8": "minecraft:light_gray_carpet", "171:9": "minecraft:cyan_carpet", "171:10": "minecraft:purple_carpet", "171:11": "minecraft:blue_carpet", "171:12": "minecraft:brown_carpet", "171:13": "minecraft:green_carpet", "171:14": "minecraft:red_carpet", "171:15": "minecraft:black_carpet", "172:0": "minecraft:terracotta", "173:0": "minecraft:coal_block", "174:0": "minecraft:packed_ice", "175:0": "minecraft:sunflower[half=lower]", "175:1": "minecraft:lilac[half=lower]", "175:2": "minecraft:tall_grass[half=lower]", "175:3": "minecraft:large_fern[half=lower]", "175:4": "minecraft:rose_bush[half=lower]", "175:5": "minecraft:peony[half=lower]", "175:8": "minecraft:sunflower[half=upper]", "175:9": "minecraft:lilac[half=upper]", "175:10": "minecraft:tall_grass[half=upper]", "175:11": "minecraft:large_fern[half=upper]", "175:12": "minecraft:rose_bush[half=upper]", "175:13": "minecraft:peony[half=upper]", "176:0": "minecraft:white_banner[rotation=0]", "176:1": "minecraft:white_banner[rotation=1]", "176:2": "minecraft:white_banner[rotation=2]", "176:3": "minecraft:white_banner[rotation=3]", "176:4": "minecraft:white_banner[rotation=4]", "176:5": "minecraft:white_banner[rotation=5]", "176:6": "minecraft:white_banner[rotation=6]", "176:7": "minecraft:white_banner[rotation=7]", "176:8": "minecraft:white_banner[rotation=8]", "176:9": "minecraft:white_banner[rotation=9]", "176:10": "minecraft:white_banner[rotation=10]", "176:11": "minecraft:white_banner[rotation=11]", "176:12": "minecraft:white_banner[rotation=12]", "176:13": "minecraft:white_banner[rotation=13]", "176:14": "minecraft:white_banner[rotation=14]", "176:15": "minecraft:white_banner[rotation=15]", "177:2": "minecraft:white_wall_banner[facing=north]", "177:3": "minecraft:white_wall_banner[facing=south]", "177:4": "minecraft:white_wall_banner[facing=west]", "177:5": "minecraft:white_wall_banner[facing=east]", "178:0": "minecraft:daylight_detector[inverted=true,power=0]", "178:1": "minecraft:daylight_detector[inverted=true,power=1]", "178:2": "minecraft:daylight_detector[inverted=true,power=2]", "178:3": "minecraft:daylight_detector[inverted=true,power=3]", "178:4": "minecraft:daylight_detector[inverted=true,power=4]", "178:5": "minecraft:daylight_detector[inverted=true,power=5]", "178:6": "minecraft:daylight_detector[inverted=true,power=6]", "178:7": "minecraft:daylight_detector[inverted=true,power=7]", "178:8": "minecraft:daylight_detector[inverted=true,power=8]", "178:9": "minecraft:daylight_detector[inverted=true,power=9]", "178:10": "minecraft:daylight_detector[inverted=true,power=10]", "178:11": "minecraft:daylight_detector[inverted=true,power=11]", "178:12": "minecraft:daylight_detector[inverted=true,power=12]", "178:13": "minecraft:daylight_detector[inverted=true,power=13]", "178:14": "minecraft:daylight_detector[inverted=true,power=14]", "178:15": "minecraft:daylight_detector[inverted=true,power=15]", "179:0": "minecraft:red_sandstone", "179:1": "minecraft:chiseled_red_sandstone", "179:2": "minecraft:cut_red_sandstone", "180:0": "minecraft:red_sandstone_stairs[half=bottom,shape=straight,facing=east]", "180:1": "minecraft:red_sandstone_stairs[half=bottom,shape=straight,facing=west]", "180:2": "minecraft:red_sandstone_stairs[half=bottom,shape=straight,facing=south]", "180:3": "minecraft:red_sandstone_stairs[half=bottom,shape=straight,facing=north]", "180:4": "minecraft:red_sandstone_stairs[half=top,shape=straight,facing=east]", "180:5": "minecraft:red_sandstone_stairs[half=top,shape=straight,facing=west]", "180:6": "minecraft:red_sandstone_stairs[half=top,shape=straight,facing=south]", "180:7": "minecraft:red_sandstone_stairs[half=top,shape=straight,facing=north]", "181:0": "minecraft:red_sandstone_slab[type=double]", "181:8": "minecraft:smooth_red_sandstone", "182:0": "minecraft:red_sandstone_slab[type=bottom]", "182:8": "minecraft:red_sandstone_slab[type=top]", "183:0": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "183:1": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "183:2": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "183:3": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "183:4": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "183:5": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "183:6": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "183:7": "minecraft:spruce_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "183:8": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "183:9": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "183:10": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "183:11": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "183:12": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "183:13": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "183:14": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "183:15": "minecraft:spruce_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "184:0": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "184:1": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "184:2": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "184:3": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "184:4": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "184:5": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "184:6": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "184:7": "minecraft:birch_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "184:8": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "184:9": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "184:10": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "184:11": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "184:12": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "184:13": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "184:14": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "184:15": "minecraft:birch_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "185:0": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "185:1": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "185:2": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "185:3": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "185:4": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "185:5": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "185:6": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "185:7": "minecraft:jungle_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "185:8": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "185:9": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "185:10": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "185:11": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "185:12": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "185:13": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "185:14": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "185:15": "minecraft:jungle_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "186:0": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "186:1": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "186:2": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "186:3": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "186:4": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "186:5": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "186:6": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "186:7": "minecraft:dark_oak_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "186:8": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "186:9": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "186:10": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "186:11": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "186:12": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "186:13": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "186:14": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "186:15": "minecraft:dark_oak_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "187:0": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=south,open=false]", "187:1": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=west,open=false]", "187:2": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=north,open=false]", "187:3": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=east,open=false]", "187:4": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=south,open=true]", "187:5": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=west,open=true]", "187:6": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=north,open=true]", "187:7": "minecraft:acacia_fence_gate[in_wall=false,powered=false,facing=east,open=true]", "187:8": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=south,open=false]", "187:9": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=west,open=false]", "187:10": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=north,open=false]", "187:11": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=east,open=false]", "187:12": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=south,open=true]", "187:13": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=west,open=true]", "187:14": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=north,open=true]", "187:15": "minecraft:acacia_fence_gate[in_wall=false,powered=true,facing=east,open=true]", "188:0": "minecraft:spruce_fence[east=false,south=false,north=false,west=false]", "189:0": "minecraft:birch_fence[east=false,south=false,north=false,west=false]", "190:0": "minecraft:jungle_fence[east=false,south=false,north=false,west=false]", "191:0": "minecraft:dark_oak_fence[east=false,south=false,north=false,west=false]", "192:0": "minecraft:acacia_fence[east=false,south=false,north=false,west=false]", "193:0": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "193:1": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "193:2": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "193:3": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "193:4": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "193:5": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "193:6": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "193:7": "minecraft:spruce_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "193:8": "minecraft:spruce_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "193:9": "minecraft:spruce_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "193:10": "minecraft:spruce_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "193:11": "minecraft:spruce_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "194:0": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "194:1": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "194:2": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "194:3": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "194:4": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "194:5": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "194:6": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "194:7": "minecraft:birch_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "194:8": "minecraft:birch_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "194:9": "minecraft:birch_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "194:10": "minecraft:birch_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "194:11": "minecraft:birch_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "195:0": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "195:1": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "195:2": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "195:3": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "195:4": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "195:5": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "195:6": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "195:7": "minecraft:jungle_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "195:8": "minecraft:jungle_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "195:9": "minecraft:jungle_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "195:10": "minecraft:jungle_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "195:11": "minecraft:jungle_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "196:0": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "196:1": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "196:2": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "196:3": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "196:4": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "196:5": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "196:6": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "196:7": "minecraft:acacia_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "196:8": "minecraft:acacia_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "196:9": "minecraft:acacia_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "196:10": "minecraft:acacia_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "196:11": "minecraft:acacia_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "197:0": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=east,open=false]", "197:1": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=south,open=false]", "197:2": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=west,open=false]", "197:3": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=north,open=false]", "197:4": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=east,open=true]", "197:5": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=south,open=true]", "197:6": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=west,open=true]", "197:7": "minecraft:dark_oak_door[hinge=right,half=lower,powered=false,facing=north,open=true]", "197:8": "minecraft:dark_oak_door[hinge=left,half=upper,powered=false,facing=east,open=false]", "197:9": "minecraft:dark_oak_door[hinge=right,half=upper,powered=false,facing=east,open=false]", "197:10": "minecraft:dark_oak_door[hinge=left,half=upper,powered=true,facing=east,open=false]", "197:11": "minecraft:dark_oak_door[hinge=right,half=upper,powered=true,facing=east,open=false]", "198:0": "minecraft:end_rod[facing=down]", "198:1": "minecraft:end_rod[facing=up]", "198:2": "minecraft:end_rod[facing=north]", "198:3": "minecraft:end_rod[facing=south]", "198:4": "minecraft:end_rod[facing=west]", "198:5": "minecraft:end_rod[facing=east]", "199:0": "minecraft:chorus_plant[east=false,south=false,north=false,west=false,up=false,down=false]", "200:0": "minecraft:chorus_flower[age=0]", "200:1": "minecraft:chorus_flower[age=1]", "200:2": "minecraft:chorus_flower[age=2]", "200:3": "minecraft:chorus_flower[age=3]", "200:4": "minecraft:chorus_flower[age=4]", "200:5": "minecraft:chorus_flower[age=5]", "201:0": "minecraft:purpur_block", "202:0": "minecraft:purpur_pillar[axis=y]", "202:4": "minecraft:purpur_pillar[axis=x]", "202:8": "minecraft:purpur_pillar[axis=z]", "203:0": "minecraft:purpur_stairs[half=bottom,shape=straight,facing=east]", "203:1": "minecraft:purpur_stairs[half=bottom,shape=straight,facing=west]", "203:2": "minecraft:purpur_stairs[half=bottom,shape=straight,facing=south]", "203:3": "minecraft:purpur_stairs[half=bottom,shape=straight,facing=north]", "203:4": "minecraft:purpur_stairs[half=top,shape=straight,facing=east]", "203:5": "minecraft:purpur_stairs[half=top,shape=straight,facing=west]", "203:6": "minecraft:purpur_stairs[half=top,shape=straight,facing=south]", "203:7": "minecraft:purpur_stairs[half=top,shape=straight,facing=north]", "204:0": "minecraft:purpur_slab[type=double]", "205:0": "minecraft:purpur_slab[type=bottom]", "205:8": "minecraft:purpur_slab[type=top]", "206:0": "minecraft:end_stone_bricks", "207:0": "minecraft:beetroots[age=0]", "207:1": "minecraft:beetroots[age=1]", "207:2": "minecraft:beetroots[age=2]", "207:3": "minecraft:beetroots[age=3]", "208:0": "minecraft:grass_path", "209:0": "minecraft:end_gateway", "210:0": "minecraft:repeating_command_block[conditional=false,facing=down]", "210:1": "minecraft:repeating_command_block[conditional=false,facing=up]", "210:2": "minecraft:repeating_command_block[conditional=false,facing=north]", "210:3": "minecraft:repeating_command_block[conditional=false,facing=south]", "210:4": "minecraft:repeating_command_block[conditional=false,facing=west]", "210:5": "minecraft:repeating_command_block[conditional=false,facing=east]", "210:8": "minecraft:repeating_command_block[conditional=true,facing=down]", "210:9": "minecraft:repeating_command_block[conditional=true,facing=up]", "210:10": "minecraft:repeating_command_block[conditional=true,facing=north]", "210:11": "minecraft:repeating_command_block[conditional=true,facing=south]", "210:12": "minecraft:repeating_command_block[conditional=true,facing=west]", "210:13": "minecraft:repeating_command_block[conditional=true,facing=east]", "211:0": "minecraft:chain_command_block[conditional=false,facing=down]", "211:1": "minecraft:chain_command_block[conditional=false,facing=up]", "211:2": "minecraft:chain_command_block[conditional=false,facing=north]", "211:3": "minecraft:chain_command_block[conditional=false,facing=south]", "211:4": "minecraft:chain_command_block[conditional=false,facing=west]", "211:5": "minecraft:chain_command_block[conditional=false,facing=east]", "211:8": "minecraft:chain_command_block[conditional=true,facing=down]", "211:9": "minecraft:chain_command_block[conditional=true,facing=up]", "211:10": "minecraft:chain_command_block[conditional=true,facing=north]", "211:11": "minecraft:chain_command_block[conditional=true,facing=south]", "211:12": "minecraft:chain_command_block[conditional=true,facing=west]", "211:13": "minecraft:chain_command_block[conditional=true,facing=east]", "212:0": "minecraft:frosted_ice[age=0]", "212:1": "minecraft:frosted_ice[age=1]", "212:2": "minecraft:frosted_ice[age=2]", "212:3": "minecraft:frosted_ice[age=3]", "213:0": "minecraft:magma_block", "214:0": "minecraft:nether_wart_block", "215:0": "minecraft:red_nether_bricks", "216:0": "minecraft:bone_block[axis=y]", "216:4": "minecraft:bone_block[axis=x]", "216:8": "minecraft:bone_block[axis=z]", "217:0": "minecraft:structure_void", "218:0": "minecraft:observer[powered=false,facing=down]", "218:1": "minecraft:observer[powered=false,facing=up]", "218:2": "minecraft:observer[powered=false,facing=north]", "218:3": "minecraft:observer[powered=false,facing=south]", "218:4": "minecraft:observer[powered=false,facing=west]", "218:5": "minecraft:observer[powered=false,facing=east]", "218:8": "minecraft:observer[powered=true,facing=down]", "218:9": "minecraft:observer[powered=true,facing=up]", "218:10": "minecraft:observer[powered=true,facing=north]", "218:11": "minecraft:observer[powered=true,facing=south]", "218:12": "minecraft:observer[powered=true,facing=west]", "218:13": "minecraft:observer[powered=true,facing=east]", "219:0": "minecraft:white_shulker_box[facing=down]", "219:1": "minecraft:white_shulker_box[facing=up]", "219:2": "minecraft:white_shulker_box[facing=north]", "219:3": "minecraft:white_shulker_box[facing=south]", "219:4": "minecraft:white_shulker_box[facing=west]", "219:5": "minecraft:white_shulker_box[facing=east]", "220:0": "minecraft:orange_shulker_box[facing=down]", "220:1": "minecraft:orange_shulker_box[facing=up]", "220:2": "minecraft:orange_shulker_box[facing=north]", "220:3": "minecraft:orange_shulker_box[facing=south]", "220:4": "minecraft:orange_shulker_box[facing=west]", "220:5": "minecraft:orange_shulker_box[facing=east]", "221:0": "minecraft:magenta_shulker_box[facing=down]", "221:1": "minecraft:magenta_shulker_box[facing=up]", "221:2": "minecraft:magenta_shulker_box[facing=north]", "221:3": "minecraft:magenta_shulker_box[facing=south]", "221:4": "minecraft:magenta_shulker_box[facing=west]", "221:5": "minecraft:magenta_shulker_box[facing=east]", "222:0": "minecraft:light_blue_shulker_box[facing=down]", "222:1": "minecraft:light_blue_shulker_box[facing=up]", "222:2": "minecraft:light_blue_shulker_box[facing=north]", "222:3": "minecraft:light_blue_shulker_box[facing=south]", "222:4": "minecraft:light_blue_shulker_box[facing=west]", "222:5": "minecraft:light_blue_shulker_box[facing=east]", "223:0": "minecraft:yellow_shulker_box[facing=down]", "223:1": "minecraft:yellow_shulker_box[facing=up]", "223:2": "minecraft:yellow_shulker_box[facing=north]", "223:3": "minecraft:yellow_shulker_box[facing=south]", "223:4": "minecraft:yellow_shulker_box[facing=west]", "223:5": "minecraft:yellow_shulker_box[facing=east]", "224:0": "minecraft:lime_shulker_box[facing=down]", "224:1": "minecraft:lime_shulker_box[facing=up]", "224:2": "minecraft:lime_shulker_box[facing=north]", "224:3": "minecraft:lime_shulker_box[facing=south]", "224:4": "minecraft:lime_shulker_box[facing=west]", "224:5": "minecraft:lime_shulker_box[facing=east]", "225:0": "minecraft:pink_shulker_box[facing=down]", "225:1": "minecraft:pink_shulker_box[facing=up]", "225:2": "minecraft:pink_shulker_box[facing=north]", "225:3": "minecraft:pink_shulker_box[facing=south]", "225:4": "minecraft:pink_shulker_box[facing=west]", "225:5": "minecraft:pink_shulker_box[facing=east]", "226:0": "minecraft:gray_shulker_box[facing=down]", "226:1": "minecraft:gray_shulker_box[facing=up]", "226:2": "minecraft:gray_shulker_box[facing=north]", "226:3": "minecraft:gray_shulker_box[facing=south]", "226:4": "minecraft:gray_shulker_box[facing=west]", "226:5": "minecraft:gray_shulker_box[facing=east]", "227:0": "minecraft:light_gray_shulker_box[facing=down]", "227:1": "minecraft:light_gray_shulker_box[facing=up]", "227:2": "minecraft:light_gray_shulker_box[facing=north]", "227:3": "minecraft:light_gray_shulker_box[facing=south]", "227:4": "minecraft:light_gray_shulker_box[facing=west]", "227:5": "minecraft:light_gray_shulker_box[facing=east]", "228:0": "minecraft:cyan_shulker_box[facing=down]", "228:1": "minecraft:cyan_shulker_box[facing=up]", "228:2": "minecraft:cyan_shulker_box[facing=north]", "228:3": "minecraft:cyan_shulker_box[facing=south]", "228:4": "minecraft:cyan_shulker_box[facing=west]", "228:5": "minecraft:cyan_shulker_box[facing=east]", "229:0": "minecraft:purple_shulker_box[facing=down]", "229:1": "minecraft:purple_shulker_box[facing=up]", "229:2": "minecraft:purple_shulker_box[facing=north]", "229:3": "minecraft:purple_shulker_box[facing=south]", "229:4": "minecraft:purple_shulker_box[facing=west]", "229:5": "minecraft:purple_shulker_box[facing=east]", "230:0": "minecraft:blue_shulker_box[facing=down]", "230:1": "minecraft:blue_shulker_box[facing=up]", "230:2": "minecraft:blue_shulker_box[facing=north]", "230:3": "minecraft:blue_shulker_box[facing=south]", "230:4": "minecraft:blue_shulker_box[facing=west]", "230:5": "minecraft:blue_shulker_box[facing=east]", "231:0": "minecraft:brown_shulker_box[facing=down]", "231:1": "minecraft:brown_shulker_box[facing=up]", "231:2": "minecraft:brown_shulker_box[facing=north]", "231:3": "minecraft:brown_shulker_box[facing=south]", "231:4": "minecraft:brown_shulker_box[facing=west]", "231:5": "minecraft:brown_shulker_box[facing=east]", "232:0": "minecraft:green_shulker_box[facing=down]", "232:1": "minecraft:green_shulker_box[facing=up]", "232:2": "minecraft:green_shulker_box[facing=north]", "232:3": "minecraft:green_shulker_box[facing=south]", "232:4": "minecraft:green_shulker_box[facing=west]", "232:5": "minecraft:green_shulker_box[facing=east]", "233:0": "minecraft:red_shulker_box[facing=down]", "233:1": "minecraft:red_shulker_box[facing=up]", "233:2": "minecraft:red_shulker_box[facing=north]", "233:3": "minecraft:red_shulker_box[facing=south]", "233:4": "minecraft:red_shulker_box[facing=west]", "233:5": "minecraft:red_shulker_box[facing=east]", "234:0": "minecraft:black_shulker_box[facing=down]", "234:1": "minecraft:black_shulker_box[facing=up]", "234:2": "minecraft:black_shulker_box[facing=north]", "234:3": "minecraft:black_shulker_box[facing=south]", "234:4": "minecraft:black_shulker_box[facing=west]", "234:5": "minecraft:black_shulker_box[facing=east]", "235:0": "minecraft:white_glazed_terracotta[facing=south]", "235:1": "minecraft:white_glazed_terracotta[facing=west]", "235:2": "minecraft:white_glazed_terracotta[facing=north]", "235:3": "minecraft:white_glazed_terracotta[facing=east]", "236:0": "minecraft:orange_glazed_terracotta[facing=south]", "236:1": "minecraft:orange_glazed_terracotta[facing=west]", "236:2": "minecraft:orange_glazed_terracotta[facing=north]", "236:3": "minecraft:orange_glazed_terracotta[facing=east]", "237:0": "minecraft:magenta_glazed_terracotta[facing=south]", "237:1": "minecraft:magenta_glazed_terracotta[facing=west]", "237:2": "minecraft:magenta_glazed_terracotta[facing=north]", "237:3": "minecraft:magenta_glazed_terracotta[facing=east]", "238:0": "minecraft:light_blue_glazed_terracotta[facing=south]", "238:1": "minecraft:light_blue_glazed_terracotta[facing=west]", "238:2": "minecraft:light_blue_glazed_terracotta[facing=north]", "238:3": "minecraft:light_blue_glazed_terracotta[facing=east]", "239:0": "minecraft:yellow_glazed_terracotta[facing=south]", "239:1": "minecraft:yellow_glazed_terracotta[facing=west]", "239:2": "minecraft:yellow_glazed_terracotta[facing=north]", "239:3": "minecraft:yellow_glazed_terracotta[facing=east]", "240:0": "minecraft:lime_glazed_terracotta[facing=south]", "240:1": "minecraft:lime_glazed_terracotta[facing=west]", "240:2": "minecraft:lime_glazed_terracotta[facing=north]", "240:3": "minecraft:lime_glazed_terracotta[facing=east]", "241:0": "minecraft:pink_glazed_terracotta[facing=south]", "241:1": "minecraft:pink_glazed_terracotta[facing=west]", "241:2": "minecraft:pink_glazed_terracotta[facing=north]", "241:3": "minecraft:pink_glazed_terracotta[facing=east]", "242:0": "minecraft:gray_glazed_terracotta[facing=south]", "242:1": "minecraft:gray_glazed_terracotta[facing=west]", "242:2": "minecraft:gray_glazed_terracotta[facing=north]", "242:3": "minecraft:gray_glazed_terracotta[facing=east]", "243:0": "minecraft:light_gray_glazed_terracotta[facing=south]", "243:1": "minecraft:light_gray_glazed_terracotta[facing=west]", "243:2": "minecraft:light_gray_glazed_terracotta[facing=north]", "243:3": "minecraft:light_gray_glazed_terracotta[facing=east]", "244:0": "minecraft:cyan_glazed_terracotta[facing=south]", "244:1": "minecraft:cyan_glazed_terracotta[facing=west]", "244:2": "minecraft:cyan_glazed_terracotta[facing=north]", "244:3": "minecraft:cyan_glazed_terracotta[facing=east]", "245:0": "minecraft:purple_glazed_terracotta[facing=south]", "245:1": "minecraft:purple_glazed_terracotta[facing=west]", "245:2": "minecraft:purple_glazed_terracotta[facing=north]", "245:3": "minecraft:purple_glazed_terracotta[facing=east]", "246:0": "minecraft:blue_glazed_terracotta[facing=south]", "246:1": "minecraft:blue_glazed_terracotta[facing=west]", "246:2": "minecraft:blue_glazed_terracotta[facing=north]", "246:3": "minecraft:blue_glazed_terracotta[facing=east]", "247:0": "minecraft:brown_glazed_terracotta[facing=south]", "247:1": "minecraft:brown_glazed_terracotta[facing=west]", "247:2": "minecraft:brown_glazed_terracotta[facing=north]", "247:3": "minecraft:brown_glazed_terracotta[facing=east]", "248:0": "minecraft:green_glazed_terracotta[facing=south]", "248:1": "minecraft:green_glazed_terracotta[facing=west]", "248:2": "minecraft:green_glazed_terracotta[facing=north]", "248:3": "minecraft:green_glazed_terracotta[facing=east]", "249:0": "minecraft:red_glazed_terracotta[facing=south]", "249:1": "minecraft:red_glazed_terracotta[facing=west]", "249:2": "minecraft:red_glazed_terracotta[facing=north]", "249:3": "minecraft:red_glazed_terracotta[facing=east]", "250:0": "minecraft:black_glazed_terracotta[facing=south]", "250:1": "minecraft:black_glazed_terracotta[facing=west]", "250:2": "minecraft:black_glazed_terracotta[facing=north]", "250:3": "minecraft:black_glazed_terracotta[facing=east]", "251:0": "minecraft:white_concrete", "251:1": "minecraft:orange_concrete", "251:2": "minecraft:magenta_concrete", "251:3": "minecraft:light_blue_concrete", "251:4": "minecraft:yellow_concrete", "251:5": "minecraft:lime_concrete", "251:6": "minecraft:pink_concrete", "251:7": "minecraft:gray_concrete", "251:8": "minecraft:light_gray_concrete", "251:9": "minecraft:cyan_concrete", "251:10": "minecraft:purple_concrete", "251:11": "minecraft:blue_concrete", "251:12": "minecraft:brown_concrete", "251:13": "minecraft:green_concrete", "251:14": "minecraft:red_concrete", "251:15": "minecraft:black_concrete", "252:0": "minecraft:white_concrete_powder", "252:1": "minecraft:orange_concrete_powder", "252:2": "minecraft:magenta_concrete_powder", "252:3": "minecraft:light_blue_concrete_powder", "252:4": "minecraft:yellow_concrete_powder", "252:5": "minecraft:lime_concrete_powder", "252:6": "minecraft:pink_concrete_powder", "252:7": "minecraft:gray_concrete_powder", "252:8": "minecraft:light_gray_concrete_powder", "252:9": "minecraft:cyan_concrete_powder", "252:10": "minecraft:purple_concrete_powder", "252:11": "minecraft:blue_concrete_powder", "252:12": "minecraft:brown_concrete_powder", "252:13": "minecraft:green_concrete_powder", "252:14": "minecraft:red_concrete_powder", "252:15": "minecraft:black_concrete_powder", "255:0": "minecraft:structure_block[mode=save]", "255:1": "minecraft:structure_block[mode=load]", "255:2": "minecraft:structure_block[mode=corner]", "255:3": "minecraft:structure_block[mode=data]" } };

// packages/catalog/src/data.ts
var catalogData = catalog_default;

// packages/catalog/src/versions.ts
function compareVersions(a, b) {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
function majorOf(id) {
  return id.split(".").slice(0, 2).join(".");
}
var VERSIONS = catalogData.versions.map((v) => ({
  id: v.id,
  dataVersion: v.dataVersion,
  dataset: v.dataset,
  legacy: catalogData.datasets[v.dataset]?.legacy ?? false,
  major: majorOf(v.id)
}));
var BY_ID = new Map(VERSIONS.map((v) => [v.id, v]));
function listVersions() {
  return VERSIONS;
}
var LATEST_VERSION = VERSIONS[0];
function resolveVersion(input) {
  const s = input.trim().toLowerCase().replace(/^(java|je|v)\s*/, "");
  if (s === "latest" || s === "") return LATEST_VERSION;
  const exact = BY_ID.get(s);
  if (exact) return exact;
  const family = s.replace(/\.(x|\*)$/, "");
  if (family !== s || /^\d+\.\d+$/.test(family)) {
    return VERSIONS.find((v) => v.major === family);
  }
  return void 0;
}
function assetVersionFor(version) {
  return version.legacy ? "1.13.2" : version.id;
}
var LATEST_DATA_RELEASE = LATEST_VERSION.dataset.replace(/^pc\//, "").replace(/~.*$/, "");
function blockDataIsOlder(version) {
  return compareVersions(version.id, LATEST_DATA_RELEASE) > 0;
}
function versionForDataVersion(dataVersion) {
  if (!dataVersion) return BY_ID.get("1.8.9") ?? VERSIONS[VERSIONS.length - 1];
  const exact = VERSIONS.find((v) => v.dataVersion === dataVersion);
  if (exact) return exact;
  return VERSIONS.find((v) => v.dataVersion !== null && v.dataVersion <= dataVersion) ?? VERSIONS[VERSIONS.length - 1];
}

// packages/catalog/src/blockState.ts
var STATE_RE = /^(?:([a-z0-9_.-]+):)?([a-z0-9_./-]+)(?:\[([^\]]*)\])?$/;
function parseBlockState(input) {
  const s = input.trim().toLowerCase().replace(/\s+/g, "");
  const m = STATE_RE.exec(s);
  if (!m)
    return { error: `"${input}" is not a valid block state (expected name[prop=value,...]).` };
  const props = {};
  if (m[3]) {
    for (const pair of m[3].split(",")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0 || eq === pair.length - 1) {
        return { error: `"${input}": property "${pair}" must look like key=value.` };
      }
      props[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return { namespace: m[1] ?? "minecraft", name: m[2], props };
}
function stringifyState(name, props, namespace = "minecraft") {
  const keys = Object.keys(props).sort();
  const base = `${namespace}:${name}`;
  if (keys.length === 0) return base;
  return `${base}[${keys.map((k) => `${k}=${props[k]}`).join(",")}]`;
}
function blockNameOf(state) {
  const noNs = state.includes(":") ? state.slice(state.indexOf(":") + 1) : state;
  const br = noNs.indexOf("[");
  return br === -1 ? noNs : noNs.slice(0, br);
}
function propsOf(state) {
  const br = state.indexOf("[");
  const out = {};
  if (br === -1) return out;
  for (const pair of state.slice(br + 1, -1).split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

// packages/catalog/src/BlockCatalog.ts
var ALIASES = {
  dirt_path: ["grass_path"],
  grass_path: ["dirt_path"],
  short_grass: ["grass"],
  grass: ["short_grass"],
  oak_sign: ["sign"],
  sign: ["oak_sign"],
  oak_wall_sign: ["wall_sign"],
  wall_sign: ["oak_wall_sign"],
  iron_chain: ["chain"],
  chain: ["iron_chain"],
  smooth_stone_slab: ["stone_slab"]
};
var FULL_CUBES = new Set(catalogData.fullCubes);
var MATERIAL_SUBSTITUTES = {
  deepslate: ["stone", "cobblestone", "andesite", "polished_andesite"],
  cobbled: ["cobblestone"],
  tuff: ["andesite", "stone"],
  calcite: ["diorite", "quartz", "white_concrete"],
  mud: ["brick", "terracotta", "granite"],
  packed: ["terracotta"],
  cherry: ["birch", "jungle"],
  bamboo: ["birch", "jungle", "oak"],
  mangrove: ["jungle", "dark_oak", "acacia"],
  crimson: ["dark_oak", "jungle"],
  warped: ["dark_prismarine", "prismarine", "spruce"],
  pale: ["birch"],
  blackstone: ["cobblestone", "stone"],
  basalt: ["stone", "andesite"],
  copper: ["terracotta", "prismarine", "brick"],
  oxidized: ["prismarine"],
  resin: ["brick", "red_sandstone"],
  amethyst: ["purpur", "magenta_concrete"],
  prismarine: ["stone", "cobblestone"],
  purpur: ["quartz", "sandstone"],
  quartz: ["smooth_stone", "snow", "white_wool"],
  concrete: ["wool", "terracotta"],
  moss: ["mossy_cobblestone", "grass", "oak_leaves"],
  andesite: ["stone", "cobblestone"],
  diorite: ["quartz", "stone"],
  granite: ["brick", "red_sandstone"],
  cinnabar: ["red_nether", "brick", "granite"],
  sulfur: ["sandstone", "yellow_terracotta"]
};
var sinceCache = null;
function blockAddedIn(name) {
  if (!sinceCache) {
    sinceCache = /* @__PURE__ */ new Map();
    const oldestFirst = [...listVersions()].reverse();
    for (const v of oldestFirst) {
      for (const n of getCatalog(v).names()) {
        if (!sinceCache.has(n)) sinceCache.set(n, v.id);
      }
    }
  }
  return sinceCache.get(name);
}
function levenshtein(a, b) {
  if (a === b) return 0;
  const prev = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      diag = tmp;
    }
  }
  return prev[b.length];
}
var BlockCatalog = class {
  version;
  blocks = /* @__PURE__ */ new Map();
  cache = /* @__PURE__ */ new Map();
  constructor(version) {
    this.version = version;
    const ds = catalogData.datasets[version.dataset];
    if (!ds) throw new Error(`No block data for Minecraft ${version.id}.`);
    for (let i = 0; i < ds.blocks.length; i += 2) {
      const name = catalogData.names[ds.blocks[i]];
      this.blocks.set(name, catalogData.sigs[ds.blocks[i + 1]] ?? []);
    }
  }
  has(name) {
    return this.blocks.has(name);
  }
  /**
   * Add a block the bundled data doesn't know yet (releases newer than minecraft-data), with
   * properties taken from the game's own resources. Existing blocks are left untouched.
   */
  augment(name, props) {
    if (this.blocks.has(name)) return false;
    this.blocks.set(name, props);
    this.cache.clear();
    return true;
  }
  /** Signature of an existing block, to reuse for a new block of the same family. */
  propSpec(name) {
    return this.blocks.get(name);
  }
  names() {
    return [...this.blocks.keys()];
  }
  get size() {
    return this.blocks.size;
  }
  props(name) {
    const spec = this.blocks.get(name);
    if (!spec) return void 0;
    return spec.map(([n, values, d]) => ({ name: n, values, default: values[d] }));
  }
  /** Allowed values of one property, or undefined if the block lacks it. */
  propValues(name, prop) {
    const spec = this.blocks.get(name);
    return spec?.find((p) => p[0] === prop)?.[1];
  }
  defaultProps(name) {
    const out = {};
    for (const [n, values, d] of this.blocks.get(name) ?? []) out[n] = values[d];
    return out;
  }
  displayName(name) {
    return catalogData.displayNames[name] ?? name.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  }
  /** Collision shape is a full cube (fences/walls/panes connect to it). */
  isFullCube(name) {
    return FULL_CUBES.has(name);
  }
  /** Map a name to this version's name for the same block, if it differs. */
  resolveName(name) {
    if (this.blocks.has(name)) return name;
    for (const alias of ALIASES[name] ?? []) if (this.blocks.has(alias)) return alias;
    return void 0;
  }
  /**
   * Alternatives for a block that is missing or misspelled: same shape in a similar material
   * (cherry_stairs → birch_stairs, deepslate_tiles → stone_bricks), the plain variant
   * (stripped_spruce_log → spruce_log), then names sharing words, then spelling.
   */
  suggest(name, limit = 4) {
    const out = [];
    const add = (n) => {
      if (this.blocks.has(n) && !out.includes(n) && n !== name) out.push(n);
    };
    const words = name.split("_");
    for (let i = 0; i < words.length; i++) {
      for (const sub of MATERIAL_SUBSTITUTES[words[i]] ?? []) {
        const swapped = [...words.slice(0, i), ...sub.split("_"), ...words.slice(i + 1)].join("_");
        add(swapped);
        add(swapped.replace(/_tile_/, "_brick_"));
        add(swapped.replace(/_tiles?\b/, "_bricks"));
        add(swapped.replace(/_tiles?$/, ""));
        add(swapped.replace(/^polished_/, ""));
        add(swapped.replace(/_bricks?$/, ""));
      }
    }
    add(name.replace(/^(stripped|polished|chiseled|cut|smooth|cracked|mossy|waxed|infested)_/, ""));
    add(name.replace(/_tiles$/, "_bricks"));
    add(name.replace(/_bricks$/, "s"));
    if (out.length < limit) {
      const wordSet = new Set(words);
      const scored = [];
      for (const n of this.blocks.keys()) {
        if (out.includes(n)) continue;
        const nw = n.split("_");
        const shared = nw.filter((w) => wordSet.has(w)).length;
        const lev = levenshtein(name, n) / Math.max(name.length, n.length);
        const score = lev - shared * 0.25 - (n.includes(name) ? 0.2 : 0);
        if (shared > 0 || lev < 0.35) scored.push([n, score]);
      }
      scored.sort((a, b) => a[1] - b[1]);
      for (const [n] of scored) {
        if (out.length >= limit) break;
        out.push(n);
      }
    }
    return out.slice(0, limit);
  }
  /** Validate and complete a block state string for this version. Memoized. */
  normalize(input) {
    const cached = this.cache.get(input);
    if (cached) return cached;
    const result = this.normalizeUncached(input);
    this.cache.set(input, result);
    return result;
  }
  normalizeUncached(input) {
    const parsed = parseBlockState(input);
    if ("error" in parsed) return { ok: false, error: parsed.error };
    if (parsed.namespace !== "minecraft") {
      return { ok: false, error: `"${input}": only vanilla minecraft: blocks are supported.` };
    }
    const name = this.resolveName(parsed.name);
    if (!name) return { ok: false, error: this.unknownBlockMessage(parsed.name) };
    const spec = this.blocks.get(name) ?? [];
    const props = {};
    for (const [n, values, d] of spec) props[n] = values[d];
    const explicit = [];
    for (const [key, value] of Object.entries(parsed.props)) {
      const def = spec.find((p) => p[0] === key);
      if (!def) {
        const known = spec.map((p) => p[0]).join(", ") || "none";
        return {
          ok: false,
          error: `"${input}": ${name} has no property "${key}" in ${this.version.id} (properties: ${known}).`
        };
      }
      if (!def[1].includes(value)) {
        return {
          ok: false,
          error: `"${input}": ${key}=${value} is invalid for ${name} (allowed: ${def[1].join(", ")}).`
        };
      }
      props[key] = value;
      explicit.push(key);
    }
    return {
      ok: true,
      state: stringifyState(name, props),
      name,
      props,
      explicit,
      ...name !== parsed.name ? { renamedFrom: parsed.name } : {}
    };
  }
  unknownBlockMessage(name) {
    const since = blockAddedIn(name);
    if (since && compareVersions(since, this.version.id) > 0) {
      const alt2 = this.suggest(name, 3);
      return `minecraft:${name} does not exist in ${this.version.id} (added in ${since}).` + (alt2.length ? ` Closest blocks available in ${this.version.id}: ${alt2.join(", ")}.` : "");
    }
    if (since) {
      return `minecraft:${name} is not available in ${this.version.id}.`;
    }
    const alt = this.suggest(name);
    return `Unknown block "minecraft:${name}".` + (alt.length ? ` Did you mean: ${alt.join(", ")}?` : "");
  }
  /** Substring search over names (all words must match), shortest names first. */
  search(query, limit = 60) {
    const words = query.toLowerCase().split(/[\s,]+/).filter(Boolean);
    const out = this.names().filter((n) => words.every((w) => n.includes(w)));
    out.sort((a, b) => a.length - b.length || a.localeCompare(b));
    return out.slice(0, limit);
  }
};
var catalogs = /* @__PURE__ */ new Map();
function getCatalog(version) {
  const info = typeof version === "string" ? resolveVersion(version) : version;
  if (!info) throw new Error(`Unsupported Minecraft version "${String(version)}".`);
  let cat = catalogs.get(info.id);
  if (!cat) {
    cat = new BlockCatalog(info);
    catalogs.set(info.id, cat);
  }
  return cat;
}

// packages/catalog/src/legacy.ts
var index = null;
var resolved = /* @__PURE__ */ new Map();
function buildIndex() {
  const map = /* @__PURE__ */ new Map();
  for (const [key, state] of Object.entries(catalogData.legacyBlocks)) {
    const [id, meta] = key.split(":").map(Number);
    const name = blockNameOf(state);
    const list2 = map.get(name) ?? [];
    list2.push({ id, meta, props: propsOf(state) });
    map.set(name, list2);
  }
  for (const list2 of map.values()) list2.sort((a, b) => a.id - b.id || a.meta - b.meta);
  return map;
}
function toLegacyIdMeta(state) {
  const hit = resolved.get(state);
  if (hit !== void 0) return hit;
  index ??= buildIndex();
  const entries = index.get(blockNameOf(state));
  let best = null;
  let bestScore = -1;
  if (entries) {
    const props = propsOf(state);
    for (const e of entries) {
      let score = 0;
      for (const [k, v] of Object.entries(e.props)) {
        if (props[k] === v) score += 2;
        else if (k in props) score -= 1;
      }
      if (score > bestScore) {
        best = e;
        bestScore = score;
      }
    }
  }
  const result = best ? { id: best.id, meta: best.meta } : null;
  resolved.set(state, result);
  return result;
}

// packages/catalog/src/terrain.ts
var FULL = new Set(catalogData.fullCubes);
var AIR = /* @__PURE__ */ new Set(["air", "cave_air", "void_air", "structure_void", "light"]);
var LIQUID = /* @__PURE__ */ new Set(["water", "lava", "bubble_column", "ice", "frosted_ice"]);
var TREE = /(_log|_wood|_stem|_hyphae|_leaves|^mushroom_stem|_mushroom_block|^mangrove_roots|^bee_nest)$/;
var LOW_GROUND = /* @__PURE__ */ new Set([
  "dirt_path",
  "grass_path",
  "farmland",
  "soul_sand",
  "mud",
  "powder_snow",
  "honey_block"
]);
function terrainClass(name) {
  if (AIR.has(name)) return "air";
  if (LIQUID.has(name)) return "liquid";
  if (TREE.test(name)) return "tree";
  if (FULL.has(name) || LOW_GROUND.has(name)) return "ground";
  return "detail";
}
var REPLACEABLE = /^(short_grass|grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|short_dry_grass|tall_dry_grass|snow|vine|glow_lichen|seagrass|tall_seagrass|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|.*_tulip|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers|leaf_litter|moss_carpet|.*_sapling|brown_mushroom|red_mushroom|sweet_berry_bush|nether_sprouts|crimson_roots|warped_roots|hanging_roots)$/;
function isReplaceablePlant(name) {
  return REPLACEABLE.test(name);
}

// packages/shared/src/assets.ts
var QUAD_STRIDE = 26;

// packages/shared/src/blockColor.ts
function cleanName(state) {
  const s = state.toLowerCase();
  const withoutNs = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  return withoutNs.replace(/\[.*$/, "");
}
var KEYWORD_COLORS = [
  { re: /sea_lantern|prismarine/, hex: "#9fc6bd" },
  { re: /end_rod/, hex: "#e6e2d6" },
  { re: /glass|pane/, hex: "#a9e0f5" },
  { re: /water/, hex: "#3b6feb" },
  { re: /lava|magma/, hex: "#d8662a" },
  { re: /glowstone|shroomlight|redstone_lamp|lantern|torch|lamp|^light$/, hex: "#f4d27a" },
  { re: /mossy/, hex: "#6f7f53" },
  { re: /cobble/, hex: "#7c7c7c" },
  { re: /stone_brick|brick_stone/, hex: "#8a8a8a" },
  { re: /deepslate/, hex: "#3b3b40" },
  { re: /blackstone|basalt|obsidian/, hex: "#2b2b33" },
  { re: /andesite|gravel/, hex: "#9a9a9a" },
  { re: /diorite|quartz|calcite/, hex: "#e7e5dd" },
  { re: /amethyst/, hex: "#9a70c4" },
  { re: /purpur/, hex: "#ab63ab" },
  { re: /granite/, hex: "#9a6a5a" },
  { re: /stone|smooth_stone/, hex: "#8f8f8f" },
  { re: /dark_oak|stripped_spruce/, hex: "#4b3621" },
  { re: /spruce/, hex: "#6f4f2a" },
  { re: /birch/, hex: "#d8c896" },
  { re: /acacia/, hex: "#b5642e" },
  { re: /jungle/, hex: "#9b6b3f" },
  { re: /mangrove/, hex: "#7a3f3a" },
  { re: /cherry/, hex: "#e3b6c8" },
  { re: /bamboo/, hex: "#c2b24a" },
  { re: /crimson/, hex: "#7b3a4b" },
  { re: /warped/, hex: "#2c8374" },
  { re: /oak|plank|log|wood|fence|stripped/, hex: "#9c7a48" },
  { re: /red_sand/, hex: "#bd6b3a" },
  { re: /sand|sandstone/, hex: "#dcd0a0" },
  { re: /nether_brick/, hex: "#3f2226" },
  { re: /brick/, hex: "#9b5b4a" },
  { re: /netherrack|nether/, hex: "#6e3334" },
  { re: /dirt|coarse|podzol|mud|clay|mycelium/, hex: "#7a5a3a" },
  { re: /grass|moss|leaves|vine|fern|kelp|lily/, hex: "#5d8a3a" },
  { re: /snow|powder_snow/, hex: "#eef3f6" },
  { re: /ice/, hex: "#9fd0ff" },
  { re: /wool|concrete|terracotta|glazed/, hex: "#b0795a" },
  { re: /netherite/, hex: "#4a4348" },
  { re: /iron/, hex: "#d8d8d8" },
  { re: /gold/, hex: "#f4d35e" },
  { re: /diamond/, hex: "#5fded0" },
  { re: /emerald/, hex: "#37c87a" },
  { re: /lapis/, hex: "#1f4ea1" },
  { re: /redstone/, hex: "#b32d2d" },
  { re: /coal/, hex: "#2a2a2a" },
  { re: /copper/, hex: "#c1714b" },
  { re: /bone/, hex: "#e3e0ca" }
];
var DYE_COLORS = {
  white: "#e3e6e6",
  light_gray: "#8e8e86",
  gray: "#3f4448",
  black: "#1a1c20",
  brown: "#7a4d2b",
  red: "#a52722",
  orange: "#f07613",
  yellow: "#f8c627",
  lime: "#64ab18",
  green: "#5a7d1d",
  cyan: "#158a8f",
  light_blue: "#3ab3da",
  blue: "#3a3cc1",
  purple: "#8a2db5",
  magenta: "#c14cc4",
  pink: "#ed9ab4"
};
var DYE_NAMES = Object.keys(DYE_COLORS).sort((a, b) => b.length - a.length);
var COLORED_BLOCK = /concrete|wool|terracotta|stained_glass|carpet|candle|shulker_box|glazed|bed|banner/;
function dyeColorFor(name) {
  for (const dye of DYE_NAMES) {
    if (name.startsWith(`${dye}_`)) return DYE_COLORS[dye] ?? null;
  }
  return null;
}
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = h * 31 + s.charCodeAt(i) | 0;
  }
  return (h % 360 + 360) % 360;
}
function blockShape(state) {
  const s = cleanName(state);
  if (/^redstone_wire$|pressure_plate$|_carpet$|^tripwire$/.test(s)) return "flat";
  if (/^(repeater|comparator|daylight_detector)$/.test(s)) return "low";
  if (/_button$|^lever$|torch$|^tripwire_hook$/.test(s)) return "small";
  if (/stairs/.test(s)) return "stairs";
  if (/slab/.test(s)) return "slab";
  if (/_bars|^bars$|fence|_pane$|chain|end_rod|lightning_rod|_wall$|wall$|_rail|^rail$|ladder/.test(s)) {
    return "thin";
  }
  if (/glass/.test(s)) return "glass";
  return "full";
}
function colorFor(state) {
  const s = state.toLowerCase();
  const name = cleanName(state);
  if (name === "redstone_wire") {
    const p = Number(/power=(\d+)/.exec(s)?.[1] ?? 0) / 15;
    const r = Math.round((p * 0.6 + (p > 0 ? 0.4 : 0.3)) * 255);
    const g = Math.round(Math.max(0, p * p * 0.7 - 0.5) * 255);
    return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}00`;
  }
  if (/lamp|torch|bulb/.test(name) && /lit=/.test(s))
    return /lit=true/.test(s) ? "#ffd25a" : "#7a5a34";
  if (/powered=true/.test(s) && /^(repeater|comparator|observer|lever)$|_button$/.test(name))
    return "#ff5a36";
  if (COLORED_BLOCK.test(name)) {
    const dye = dyeColorFor(name);
    if (dye) return dye;
  }
  for (const { re, hex } of KEYWORD_COLORS) {
    if (re.test(name)) return hex;
  }
  return `hsl(${hashHue(s)}, 42%, 55%)`;
}

// packages/shared/src/version.ts
var APP_VERSION = "0.6.1";

// apps/server/src/assets/ModelBaker.ts
var DIRS = ["down", "up", "north", "south", "west", "east"];
var DIR_INDEX = {
  down: 0,
  up: 1,
  north: 2,
  south: 3,
  west: 4,
  east: 5,
  bottom: 0,
  top: 1
};
var NORMALS = [
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
  [-1, 0, 0],
  [1, 0, 0]
];
var GRASS = 9551193;
var FOLIAGE = 7842607;
var TINTS = [
  [
    /^(grass_block|short_grass|grass|tall_grass|fern|large_fern|potted_fern|sugar_cane|bush)$/,
    GRASS
  ],
  [/^spruce_leaves$/, 6396257],
  [/^birch_leaves$/, 8431445],
  [/^(oak_leaves|jungle_leaves|acacia_leaves|dark_oak_leaves|mangrove_leaves|vine)$/, FOLIAGE],
  [/^lily_pad$/, 2129968],
  [/^(water|water_cauldron|bubble_column)$/, 4159204],
  [/^leaf_litter$/, 10848842],
  [/^(attached_)?(melon|pumpkin)_stem$/, 14731036],
  [/^redstone_wire$/, 11796480]
];
function wireColor(power) {
  const f = Math.max(0, Math.min(15, power)) / 15;
  const r = f * 0.6 + (f > 0 ? 0.4 : 0.3);
  const g = Math.min(1, Math.max(0, f * f * 0.7 - 0.5));
  const b = Math.min(1, Math.max(0, f * f * 0.6 - 0.7));
  const c = (v) => Math.round(v * 255);
  return c(r) << 16 | c(g) << 8 | c(b);
}
var SELF_CULL = /(^|_)glass$|^ice$|^packed_ice$|^blue_ice$|^slime_block$|^honey_block$|^water$|^lava$|^tinted_glass$/;
var INVISIBLE = /^(air|cave_air|void_air|barrier|light|structure_void|moving_piston)$/;
function faceCorners(face, f, t) {
  switch (face) {
    case "north":
      return [
        [t[0], t[1], f[2]],
        [t[0], f[1], f[2]],
        [f[0], f[1], f[2]],
        [f[0], t[1], f[2]]
      ];
    case "south":
      return [
        [f[0], t[1], t[2]],
        [f[0], f[1], t[2]],
        [t[0], f[1], t[2]],
        [t[0], t[1], t[2]]
      ];
    case "west":
      return [
        [f[0], t[1], f[2]],
        [f[0], f[1], f[2]],
        [f[0], f[1], t[2]],
        [f[0], t[1], t[2]]
      ];
    case "east":
      return [
        [t[0], t[1], t[2]],
        [t[0], f[1], t[2]],
        [t[0], f[1], f[2]],
        [t[0], t[1], f[2]]
      ];
    case "up":
      return [
        [f[0], t[1], f[2]],
        [f[0], t[1], t[2]],
        [t[0], t[1], t[2]],
        [t[0], t[1], f[2]]
      ];
    case "down":
      return [
        [f[0], f[1], t[2]],
        [f[0], f[1], f[2]],
        [t[0], f[1], f[2]],
        [t[0], f[1], t[2]]
      ];
  }
}
function defaultUv(face, f, t) {
  switch (face) {
    case "down":
      return [f[0], 16 - t[2], t[0], 16 - f[2]];
    case "up":
      return [f[0], f[2], t[0], t[2]];
    case "north":
      return [16 - t[0], 16 - t[1], 16 - f[0], 16 - f[1]];
    case "south":
      return [f[0], 16 - t[1], t[0], 16 - f[1]];
    case "west":
      return [f[2], 16 - t[1], t[2], 16 - f[1]];
    case "east":
      return [16 - t[2], 16 - t[1], 16 - f[2], 16 - f[1]];
  }
}
function lockedUv(dir, p) {
  switch (dir) {
    case 0:
      return [p[0], 16 - p[2]];
    case 1:
      return [p[0], p[2]];
    case 2:
      return [16 - p[0], 16 - p[1]];
    case 3:
      return [p[0], 16 - p[1]];
    case 4:
      return [p[2], 16 - p[1]];
    default:
      return [16 - p[2], 16 - p[1]];
  }
}
function rotateAround(p, axis2, rad, o) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const x = p[0] - o[0];
  const y = p[1] - o[1];
  const z3 = p[2] - o[2];
  let r;
  if (axis2 === "x") r = [x, y * c - z3 * s, y * s + z3 * c];
  else if (axis2 === "y") r = [x * c + z3 * s, y, -x * s + z3 * c];
  else r = [x * c - y * s, x * s + y * c, z3];
  return [r[0] + o[0], r[1] + o[1], r[2] + o[2]];
}
function nearestDir(n) {
  let best = 1;
  let bestDot = -Infinity;
  NORMALS.forEach((d, i) => {
    const dot = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
    if (dot > bestDot) {
      bestDot = dot;
      best = i;
    }
  });
  return best;
}
function round4(v) {
  return Math.round(v * 1e4) / 1e4;
}
function matches(cond, props) {
  if ("OR" in cond) return cond.OR.some((c) => matches(c, props));
  if ("AND" in cond) return cond.AND.every((c) => matches(c, props));
  return Object.entries(cond).every(([k, v]) => {
    const allowed = String(v).split("|");
    return allowed.includes(props[k] ?? "");
  });
}
function variantKeyMatches(key, props) {
  if (key === "" || key === "normal") return true;
  return key.split(",").every((pair) => {
    const [k, v] = pair.split("=");
    return props[k] === v;
  });
}
var DYES = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "light_gray",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black"
];
function textureName(value) {
  if (typeof value === "string") return value;
  return typeof value?.sprite === "string" ? value.sprite : void 0;
}
var ModelBaker = class {
  constructor(pack) {
    this.pack = pack;
    pack.manifest.textures.forEach((n, i) => this.layerOf.set(n, i));
  }
  pack;
  layerOf = /* @__PURE__ */ new Map();
  resolved = /* @__PURE__ */ new Map();
  cache = /* @__PURE__ */ new Map();
  bake(state) {
    const hit = this.cache.get(state);
    if (hit) return hit;
    const baked = this.bakeUncached(state);
    this.cache.set(state, baked);
    return baked;
  }
  texLayer(ref, textures) {
    let r = ref;
    for (let i = 0; i < 10 && r?.startsWith("#"); i++) r = textures[r.slice(1)];
    if (!r) return 0;
    const name = r.replace(/^minecraft:/, "").replace(/^block\//, "").replace(/^blocks\//, "");
    return this.layerOf.get(name) ?? 0;
  }
  resolve(ref) {
    const key = ref.replace(/^minecraft:/, "");
    const hit = this.resolved.get(key);
    if (hit !== void 0) return hit;
    let out = null;
    const chain = [];
    let cur = key;
    for (let depth = 0; cur && depth < 16; depth++) {
      const m = this.pack.models[cur];
      if (!m) break;
      chain.push(m);
      cur = m.parent?.replace(/^minecraft:/, "");
      if (cur && !cur.includes("/")) cur = `block/${cur}`;
    }
    if (chain.length > 0) {
      const textures = {};
      let elements = [];
      let ao = true;
      for (let i = chain.length - 1; i >= 0; i--) {
        const m = chain[i];
        for (const [key2, value] of Object.entries(m.textures ?? {})) {
          const sprite = textureName(value);
          if (sprite !== void 0) textures[key2] = sprite;
        }
        if (m.elements) elements = m.elements;
        if (m.ambientocclusion === false) ao = false;
      }
      out = { textures, elements, ao };
    }
    this.resolved.set(key, out);
    return out;
  }
  /** Biome/fixed colour the game applies to tinted faces; untinted blocks (cherry, azalea…) keep their texture colour. */
  tintFor(name, props) {
    if (name === "redstone_wire" && props?.power !== void 0)
      return wireColor(Number(props.power));
    for (const [re, color] of TINTS) if (re.test(name)) return color;
    return -1;
  }
  /** Quads of one model placed with a variant rotation. */
  bakeModel(model, name, rx, ry, uvlock, out, props) {
    const center = [8, 8, 8];
    const tint = this.tintFor(name, props);
    for (const el of model.elements) {
      for (const face of DIRS) {
        const fd = el.faces[face];
        if (!fd) continue;
        let pts = faceCorners(face, el.from, el.to);
        const uv = fd.uv ?? defaultUv(face, el.from, el.to);
        let uvs = [
          [uv[0], uv[1]],
          [uv[0], uv[3]],
          [uv[2], uv[3]],
          [uv[2], uv[1]]
        ];
        if (fd.rotation) {
          const steps = (fd.rotation / 90 % 4 + 4) % 4;
          const cw = [uvs[0], uvs[3], uvs[2], uvs[1]];
          const rot = cw.map((_, i) => cw[(i - steps + 4) % 4]);
          uvs = [rot[0], rot[3], rot[2], rot[1]];
        }
        let normal = NORMALS[DIR_INDEX[face]];
        if (el.rotation && el.rotation.angle) {
          const r = el.rotation;
          const rad = r.angle * Math.PI / 180;
          pts = pts.map((p) => rotateAround(p, r.axis, rad, r.origin));
          if (r.rescale) {
            const k = 1 / Math.cos(rad);
            pts = pts.map((p) => {
              const q = [...p];
              for (const a of [0, 1, 2]) {
                if (r.axis === "x" && a === 0 || r.axis === "y" && a === 1 || r.axis === "z" && a === 2)
                  continue;
                q[a] = (p[a] - r.origin[a]) * k + r.origin[a];
              }
              return q;
            });
          }
          normal = rotateAround(normal, r.axis, rad, [0, 0, 0]);
        }
        let cull = fd.cullface !== void 0 ? DIR_INDEX[fd.cullface] ?? -1 : -1;
        if (rx || ry) {
          const radX = -rx * Math.PI / 180;
          const radY = -ry * Math.PI / 180;
          pts = pts.map((p) => rotateAround(rotateAround(p, "x", radX, center), "y", radY, center));
          normal = rotateAround(rotateAround(normal, "x", radX, [0, 0, 0]), "y", radY, [0, 0, 0]);
          if (cull >= 0) {
            const cn = rotateAround(
              rotateAround(NORMALS[cull], "x", radX, [0, 0, 0]),
              "y",
              radY,
              [0, 0, 0]
            );
            cull = nearestDir(cn);
          }
        }
        const dir = nearestDir(normal);
        if (uvlock && (rx || ry)) uvs = pts.map((p) => lockedUv(dir, p));
        const layer = this.texLayer(fd.texture, model.textures);
        const alpha = this.pack.manifest.alpha[layer] ?? 0;
        for (const p of pts) out.push(round4(p[0] / 16), round4(p[1] / 16), round4(p[2] / 16));
        for (const [u, v] of uvs) out.push(round4(u / 16), round4(v / 16));
        out.push(
          layer,
          cull,
          el.shade === false ? -1 : dir,
          fd.tintindex !== void 0 && fd.tintindex >= 0 ? tint : -1,
          alpha,
          model.ao ? 1 : 0
        );
      }
    }
  }
  isFullOpaque(model) {
    return model.elements.some((el) => {
      if (el.rotation?.angle) return false;
      if (el.from.some((v) => v !== 0) || el.to.some((v) => v !== 16)) return false;
      return DIRS.every((d) => {
        const f = el.faces[d];
        if (!f) return false;
        return (this.pack.manifest.alpha[this.texLayer(f.texture, model.textures)] ?? 0) === 0;
      });
    });
  }
  bakeUncached(state) {
    const name = blockNameOf(state);
    const props = propsOf(state);
    const empty = { v: [{ w: 1, q: [] }], full: false, self: false };
    if (INVISIBLE.test(name)) return empty;
    if (name === "water" || name === "lava" || name === "bubble_column") {
      const fluid = name === "lava" ? "lava" : "water";
      return {
        ...empty,
        self: true,
        fluid,
        fluidLevel: name === "bubble_column" ? 0 : Number(props.level ?? 0) || 0,
        fluidTex: [this.layerOf.get(`${fluid}_still`) ?? 0, this.layerOf.get(`${fluid}_flow`) ?? 0],
        fluidTint: fluid === "water" ? 4159204 : -1
      };
    }
    const bs = this.pack.blockstates[name];
    const variants = [];
    if (bs?.variants) {
      const key = Object.keys(bs.variants).find((k) => variantKeyMatches(k, props));
      const value = key !== void 0 ? bs.variants[key] : void 0;
      if (value) {
        const list2 = Array.isArray(value) ? value : [value];
        for (const ref of list2) variants.push({ w: ref.weight ?? 1, refs: [ref] });
      }
    } else if (bs?.multipart) {
      const refs = [];
      for (const part of bs.multipart) {
        if (part.when && !matches(part.when, props)) continue;
        const apply = Array.isArray(part.apply) ? part.apply[0] : part.apply;
        if (apply) refs.push(apply);
      }
      variants.push({ w: 1, refs });
    }
    let full = false;
    const out = [];
    for (const v of variants) {
      const q = [];
      for (const ref of v.refs) {
        const model = this.resolve(ref.model);
        if (!model) continue;
        if (model.elements.length === 0) continue;
        if (variants.length && out.length === 0 && this.isFullOpaque(model)) full = true;
        this.bakeModel(model, name, ref.x ?? 0, ref.y ?? 0, ref.uvlock ?? false, q, props);
      }
      out.push({ w: v.w, q });
    }
    if (out.every((v) => v.q.length === 0)) {
      const stand = this.standIn(name, props, variants[0]?.refs[0]?.model);
      if (stand) return stand;
    }
    if (props.waterlogged === "true") {
      for (const v of out) this.waterOverlay(v.q);
    }
    return { v: out.length ? out : [{ w: 1, q: [] }], full, self: SELF_CULL.test(name) };
  }
  waterOverlay(q) {
    const still = this.layerOf.get("water_still") ?? 0;
    const model = {
      textures: { w: `block/${this.pack.manifest.textures[still]}` },
      ao: false,
      elements: [
        {
          from: [0, 0, 0],
          to: [16, 14, 16],
          faces: Object.fromEntries(
            DIRS.map((d) => [d, { texture: "#w", cullface: d, tintindex: 0 }])
          )
        }
      ]
    };
    this.bakeModel(model, "water", 0, 0, false, q);
  }
  /** Simple shapes for blocks the game renders in code (block entities). */
  standIn(name, props, modelRef) {
    const model = modelRef ? this.resolve(modelRef) : null;
    let particle = model?.textures.particle ?? "block/oak_planks";
    for (let i = 0; i < 5 && particle.startsWith("#"); i++)
      particle = model?.textures[particle.slice(1)] ?? "block/oak_planks";
    const dye = DYES.find((d) => name.startsWith(`${d}_`));
    const box2 = (from, to, tex = "#p") => ({
      from,
      to,
      faces: Object.fromEntries(DIRS.map((d) => [d, { texture: tex }]))
    });
    const textures = {
      p: particle,
      wool: `block/${dye ?? "white"}_wool`,
      white: "block/white_wool"
    };
    const facingY = { north: 0, east: 90, south: 180, west: 270 };
    let elements = [];
    let ry = facingY[props.facing ?? "north"] ?? 0;
    if (/chest$/.test(name)) {
      elements = [box2([1, 0, 1], [15, 14, 15]), box2([7, 7, 0], [9, 11, 1], "#p")];
    } else if (name.endsWith("_bed")) {
      elements = [
        box2([0, 3, 0], [16, 9, 16], "#wool"),
        box2([0, 0, 0], [3, 3, 3]),
        box2([13, 0, 0], [16, 3, 3])
      ];
      if (props.part === "head") elements.push(box2([2, 9, 1], [14, 11, 7], "#white"));
      ry = (ry + 180) % 360;
    } else if (name.endsWith("_wall_hanging_sign")) {
      elements = [box2([1, 0, 7], [15, 10, 9]), box2([0, 14, 6], [16, 16, 10])];
    } else if (name.endsWith("_hanging_sign")) {
      elements = [box2([1, 0, 7], [15, 10, 9])];
      ry = Number(props.rotation ?? 0) * 22.5;
    } else if (name.endsWith("_wall_sign")) {
      elements = [box2([0, 4.5, 14], [16, 12.5, 16])];
    } else if (name.endsWith("_sign")) {
      elements = [box2([7.25, 0, 7.25], [8.75, 9.3, 8.75]), box2([0, 9.3, 7.25], [16, 17.3, 8.75])];
      ry = Number(props.rotation ?? 0) * 22.5 + 180;
    } else if (name.endsWith("_wall_banner")) {
      elements = [box2([1, -14, 14], [15, 14, 15], "#wool"), box2([0, 14, 13], [16, 15.5, 16])];
    } else if (name.endsWith("_banner")) {
      elements = [
        box2([7.25, 0, 7.25], [8.75, 28, 8.75]),
        box2([1, 0, 8.75], [15, 28, 9.75], "#wool"),
        box2([0, 28, 7.25], [16, 29.5, 9.25])
      ];
      ry = Number(props.rotation ?? 0) * 22.5 + 180;
    } else if (/_wall_(head|skull)$/.test(name)) {
      elements = [box2([4, 4, 8], [12, 12, 16])];
    } else if (/_(head|skull)$/.test(name)) {
      elements = [box2([4, 0, 4], [12, 8, 12])];
      ry = Number(props.rotation ?? 0) * 22.5;
    } else if (name === "decorated_pot") {
      elements = [box2([1, 0, 1], [15, 16, 15])];
    } else if (name === "conduit") {
      elements = [box2([5, 5, 5], [11, 11, 11])];
    } else if (model) {
      elements = [box2([0, 0, 0], [16, 16, 16])];
    } else {
      return null;
    }
    const q = [];
    this.bakeModel({ textures, elements, ao: true }, name, 0, ry, false, q);
    return { v: [{ w: 1, q }], full: false, self: false };
  }
  /** Average top and side colors of a state (for the flat fallback renderer). */
  colors(state) {
    const baked = this.bake(state);
    const q = baked.v[0]?.q ?? [];
    let top = -1;
    let side = -1;
    for (let i = 0; i < q.length; i += QUAD_STRIDE) {
      const layer = q[i + 20];
      const dir = q[i + 22];
      let color = this.pack.manifest.avg[layer] ?? 8421504;
      const tint = q[i + 23];
      if (tint >= 0) color = multiply(color, tint);
      if (dir === 1 && top < 0) top = color;
      if (dir >= 2 && side < 0) side = color;
    }
    if (baked.fluid) {
      const c = baked.fluid === "water" ? 4159204 : 14182942;
      return { top: c, side: c };
    }
    if (top < 0 && side < 0) return null;
    return { top: top < 0 ? side : top, side: side < 0 ? top : side };
  }
};
function multiply(a, b) {
  const r = (a >> 16 & 255) * (b >> 16 & 255) / 255;
  const g = (a >> 8 & 255) * (b >> 8 & 255) / 255;
  const bl = (a & 255) * (b & 255) / 255;
  return Math.round(r) << 16 | Math.round(g) << 8 | Math.round(bl);
}

// apps/server/src/assets/AssetStore.ts
var PACK_FORMAT = 3;
var AssetStore = class {
  constructor(onStatus = () => {
  }) {
    this.onStatus = onStatus;
  }
  onStatus;
  packs = /* @__PURE__ */ new Map();
  loading = /* @__PURE__ */ new Map();
  status = /* @__PURE__ */ new Map();
  getStatus(version) {
    checkVersion(version);
    if (this.packs.has(version)) return { version, state: "ready" };
    return this.status.get(version) ?? { version, state: "missing" };
  }
  peek(version) {
    checkVersion(version);
    return this.packs.get(version);
  }
  setStatus(s) {
    this.status.set(s.version, s);
    this.onStatus(s);
  }
  ensure(version) {
    checkVersion(version);
    const ready = this.packs.get(version);
    if (ready) return Promise.resolve(ready);
    let p = this.loading.get(version);
    if (!p) {
      p = this.load(version).finally(() => this.loading.delete(version));
      this.loading.set(version, p);
    }
    return p;
  }
  async load(version) {
    const dir = appDir("assets", version);
    const packFile = join3(dir, "pack.json");
    const atlasFile = join3(dir, "atlas.png");
    try {
      let data = null;
      let atlas = null;
      if (existsSync2(packFile) && existsSync2(atlasFile)) {
        const parsed = JSON.parse(readFileSync2(packFile, "utf8"));
        if (parsed.format === PACK_FORMAT) {
          data = parsed;
          atlas = readFileSync2(atlasFile);
        }
      }
      if (!data || !atlas) {
        this.setStatus({
          version,
          state: "loading",
          message: `Preparing Minecraft ${version} textures\u2026`
        });
        const progress = (message, fraction) => this.setStatus({
          version,
          state: "loading",
          message,
          ...fraction !== void 0 ? { progress: fraction } : {}
        });
        const jar = await obtainClientJar(version, progress);
        const built = await buildPack(version, jar, progress);
        data = built.data;
        atlas = built.atlas;
        writeFileSync2(packFile, JSON.stringify({ format: PACK_FORMAT, ...data }));
        writeFileSync2(atlasFile, atlas);
      }
      const pack = { data, atlas, baker: new ModelBaker(data) };
      this.packs.set(version, pack);
      this.setStatus({ version, state: "ready" });
      return pack;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus({ version, state: "error", message });
      throw error;
    }
  }
  async bake(version, states) {
    checkVersion(version);
    const pack = await this.ensure(version);
    const out = {};
    for (const s of states) out[s] = pack.baker.bake(s);
    return out;
  }
};

// apps/server/src/config.ts
import { existsSync as existsSync3 } from "node:fs";
import { fileURLToPath } from "node:url";
function resolveGuides() {
  const candidates = [
    fileURLToPath(new URL("./guides", import.meta.url)),
    fileURLToPath(new URL("../guides", import.meta.url))
  ];
  return candidates.find((d) => existsSync3(d)) ?? candidates[1];
}
function resolveWebDist() {
  const candidates = [];
  if (process.env.WEB_DIST_PATH) {
    candidates.push(process.env.WEB_DIST_PATH);
  }
  candidates.push(fileURLToPath(new URL("./web/dist", import.meta.url)));
  candidates.push(fileURLToPath(new URL("../../web/dist", import.meta.url)));
  for (const dir of candidates) {
    if (existsSync3(`${dir}/index.html`)) {
      return dir;
    }
  }
  return candidates[candidates.length - 1];
}
function loadConfig(argv = process.argv.slice(2)) {
  const host = "127.0.0.1";
  const port = Number.parseInt(process.env.PORT ?? "", 10) || 8765;
  const mcpMode = argv.includes("--mcp") || process.env.MCP === "1";
  const baseUrl = `http://${host}:${port}`;
  const webDist = resolveWebDist();
  return { host, port, baseUrl, mcpMode, webDist, guidesDir: resolveGuides() };
}

// apps/server/src/core/BuildService.ts
import { existsSync as existsSync8, mkdirSync as mkdirSync3, readFileSync as readFileSync7, writeFileSync as writeFileSync5 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname2, extname, isAbsolute, join as join8, resolve as resolve2 } from "node:path";
import { gzipSync as gzipSync4 } from "node:zlib";
import jsonpatch from "fast-json-patch";

// packages/block-compiler/src/BlockVolume.ts
var AIR2 = "minecraft:air";
function sortPair(a, b) {
  return a <= b ? [a, b] : [b, a];
}
var BlockVolume = class _BlockVolume {
  sizeX;
  sizeY;
  sizeZ;
  /** Spec coordinates of local cell (0,0,0). */
  origin;
  palette;
  data;
  /** Which operation wrote each cell (index into provenance table), 0 = none. */
  prov;
  blockEntities;
  paletteIndex;
  constructor(sizeX, sizeY, sizeZ, origin = [0, 0, 0], palette = [AIR2], data, prov, blockEntities = []) {
    this.sizeX = sizeX;
    this.sizeY = sizeY;
    this.sizeZ = sizeZ;
    this.origin = origin;
    this.palette = palette;
    this.data = data ?? new Uint16Array(sizeX * sizeY * sizeZ);
    this.prov = prov ?? new Uint16Array(sizeX * sizeY * sizeZ);
    this.blockEntities = blockEntities;
    this.paletteIndex = new Map(palette.map((s, i) => [s, i]));
  }
  get volume() {
    return this.sizeX * this.sizeY * this.sizeZ;
  }
  index(x, y, z3) {
    return x + this.sizeX * (z3 + this.sizeZ * y);
  }
  inBounds(x, y, z3) {
    return x >= 0 && y >= 0 && z3 >= 0 && x < this.sizeX && y < this.sizeY && z3 < this.sizeZ;
  }
  idFor(state) {
    const hit = this.paletteIndex.get(state);
    if (hit !== void 0) return hit;
    const id = this.palette.length;
    this.palette.push(state);
    this.paletteIndex.set(state, id);
    return id;
  }
  getId(x, y, z3) {
    if (!this.inBounds(x, y, z3)) return 0;
    return this.data[this.index(x, y, z3)];
  }
  getState(x, y, z3) {
    return this.palette[this.getId(x, y, z3)] ?? AIR2;
  }
  setState(x, y, z3, state) {
    if (!this.inBounds(x, y, z3)) return;
    this.data[this.index(x, y, z3)] = this.idFor(state);
  }
  /** Non-air block count per state. */
  counts() {
    const byId = new Uint32Array(this.palette.length);
    for (let i = 0; i < this.data.length; i++) byId[this.data[i]]++;
    const out = /* @__PURE__ */ new Map();
    for (let id = 1; id < byId.length; id++) {
      const n = byId[id];
      if (n > 0) out.set(this.palette[id], n);
    }
    return out;
  }
  countBlocks() {
    let n = 0;
    for (let i = 0; i < this.data.length; i++) if (this.data[i] !== 0) n++;
    return n;
  }
  /** Drop unused palette entries and renumber (air stays 0). Returns a new volume. */
  compact() {
    const used = new Uint8Array(this.palette.length);
    for (let i = 0; i < this.data.length; i++) used[this.data[i]] = 1;
    const remap = new Uint16Array(this.palette.length);
    const palette = [AIR2];
    for (let id = 1; id < this.palette.length; id++) {
      if (!used[id]) continue;
      remap[id] = palette.length;
      palette.push(this.palette[id]);
    }
    const data = new Uint16Array(this.data.length);
    for (let i = 0; i < data.length; i++) data[i] = remap[this.data[i]];
    return new _BlockVolume(
      this.sizeX,
      this.sizeY,
      this.sizeZ,
      this.origin,
      palette,
      data,
      this.prov,
      this.blockEntities
    );
  }
  /** The cells from `lo` to `hi` (local, inclusive) as a new volume; same palette. */
  crop(lo, hi) {
    const sx = hi[0] - lo[0] + 1;
    const sy = hi[1] - lo[1] + 1;
    const sz = hi[2] - lo[2] + 1;
    const data = new Uint16Array(sx * sy * sz);
    const prov = new Uint16Array(sx * sy * sz);
    let i = 0;
    for (let y = 0; y < sy; y++)
      for (let z3 = 0; z3 < sz; z3++) {
        const from = this.index(lo[0], lo[1] + y, lo[2] + z3);
        data.set(this.data.subarray(from, from + sx), i);
        prov.set(this.prov.subarray(from, from + sx), i);
        i += sx;
      }
    const blockEntities = this.blockEntities.filter(
      (be) => be.pos[0] >= lo[0] && be.pos[0] <= hi[0] && be.pos[1] >= lo[1] && be.pos[1] <= hi[1] && be.pos[2] >= lo[2] && be.pos[2] <= hi[2]
    ).map((be) => ({
      ...be,
      pos: [be.pos[0] - lo[0], be.pos[1] - lo[1], be.pos[2] - lo[2]]
    }));
    return new _BlockVolume(
      sx,
      sy,
      sz,
      [this.origin[0] + lo[0], this.origin[1] + lo[1], this.origin[2] + lo[2]],
      this.palette,
      data,
      prov,
      blockEntities
    ).compact();
  }
  /** state -> positions, iterating in YZX order. */
  toInstanceGroups() {
    const groups = {};
    let i = 0;
    for (let y = 0; y < this.sizeY; y++) {
      for (let z3 = 0; z3 < this.sizeZ; z3++) {
        for (let x = 0; x < this.sizeX; x++, i++) {
          const id = this.data[i];
          if (id === 0) continue;
          (groups[this.palette[id]] ??= []).push([x, y, z3]);
        }
      }
    }
    return groups;
  }
};

// packages/build-spec/src/schema.ts
import { z } from "zod";
var vec3 = z.tuple([z.number().int(), z.number().int(), z.number().int()]);
var vec3f = z.tuple([z.number(), z.number(), z.number()]);
var vec2 = z.tuple([z.number().int(), z.number().int()]);
var blockRef = z.string().min(1);
var axis = z.enum(["x", "y", "z"]);
var horizontalAxis = z.enum(["x", "z"]);
var direction = z.enum(["north", "south", "east", "west"]);
var rotation = z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
var mask = z.union([z.enum(["air", "solid"]), z.array(blockRef).min(1)]);
var common = {
  /** Stable name so later edits can target this operation. */
  id: z.string().min(1).optional(),
  note: z.string().optional(),
  mask: mask.optional()
};
var boxOp = z.object({
  type: z.literal("box"),
  ...common,
  from: vec3,
  to: vec3,
  block: blockRef,
  /** Only the 6-sided shell. */
  hollow: z.boolean().optional(),
  /** Only the 4 vertical sides (no floor/ceiling). */
  walls: z.boolean().optional(),
  thickness: z.number().int().positive().optional(),
  /** With hollow/walls: also fill the inside with this (e.g. "air" to carve it out). */
  inner: blockRef.optional()
}).strict();
var lineOp = z.object({
  type: z.literal("line"),
  ...common,
  from: vec3.optional(),
  to: vec3.optional(),
  /** Polyline through these points (instead of from/to). */
  points: z.array(vec3).min(2).optional(),
  block: blockRef,
  /** Brush radius; 0 = single-block line. */
  radius: z.number().nonnegative().optional()
}).strict();
var cylinderOp = z.object({
  type: z.literal("cylinder"),
  ...common,
  /** Center of the base disc. */
  center: vec3f,
  radius: z.number().positive(),
  /** Ellipse: second radius (z for vertical cylinders). */
  radius2: z.number().positive().optional(),
  /** Radius at the top end (frustum); 0 makes a cone. */
  radiusTop: z.number().nonnegative().optional(),
  height: z.number().int().positive(),
  axis: axis.optional(),
  block: blockRef,
  hollow: z.boolean().optional(),
  thickness: z.number().positive().optional()
}).strict();
var coneOp = z.object({
  type: z.literal("cone"),
  ...common,
  center: vec3f,
  radius: z.number().positive(),
  height: z.number().int().positive(),
  axis: axis.optional(),
  block: blockRef,
  hollow: z.boolean().optional()
}).strict();
var sphereOp = z.object({
  type: z.literal("sphere"),
  ...common,
  center: vec3f,
  radius: z.number().positive().optional(),
  /** Ellipsoid radii [rx, ry, rz] (instead of radius). */
  radii: z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]).optional(),
  block: blockRef,
  hollow: z.boolean().optional(),
  thickness: z.number().positive().optional(),
  /** Keep only one half: "top" makes a dome. */
  half: z.enum(["top", "bottom", "north", "south", "east", "west"]).optional()
}).strict();
var domeOp = z.object({
  type: z.literal("dome"),
  ...common,
  /** Center of the dome's base circle. */
  center: vec3f,
  radius: z.number().positive(),
  /** Vertical radius (defaults to radius). */
  height: z.number().positive().optional(),
  block: blockRef,
  hollow: z.boolean().optional(),
  thickness: z.number().positive().optional()
}).strict();
var polygonOp = z.object({
  type: z.literal("polygon"),
  ...common,
  /** Footprint corners [x, z] in order. */
  points: z.array(vec2).min(3),
  y: z.number().int(),
  height: z.number().int().positive(),
  block: blockRef,
  /** Only the outline walls. */
  hollow: z.boolean().optional(),
  thickness: z.number().int().positive().optional()
}).strict();
var roofOp = z.object({
  type: z.literal("roof"),
  ...common,
  shape: z.enum(["gable", "hip", "shed", "flat", "cone"]),
  /** Wall footprint: from/to x,z are the outer wall faces; from.y is the first layer above the walls. */
  from: vec3.optional(),
  to: vec3.optional(),
  /** cone: center [x, y, z] (y = first layer) and radius of the wall circle. */
  center: vec3f.optional(),
  radius: z.number().positive().optional(),
  /** Stairs block (or palette key) for the slopes. A full block makes a stepped roof. */
  block: blockRef,
  /** gable: direction the ridge runs (default: the longer side). */
  axis: horizontalAxis.optional(),
  /** shed: the side the roof rises toward. */
  rise: direction.optional(),
  /** Rise per horizontal block: 0.5 shallow, 1 classic 45°, 2 steep. */
  pitch: z.number().positive().max(4).optional(),
  /** Rise per row from the eave inward, e.g. [2,2,1,1,0.5] for a curved/gambrel roof. */
  profile: z.array(z.number().positive().max(4)).min(1).optional(),
  /** Blocks the roof extends past the walls (default 1). */
  overhang: z.number().int().nonnegative().optional(),
  /** Slab used for half steps and the ridge (default: derived from the stairs). */
  slab: blockRef.optional(),
  /** Full block used to close steep steps and under the ridge (default: derived). */
  full: blockRef.optional(),
  /** Fill the triangular gable ends above the walls with this. */
  gable: blockRef.optional(),
  /** Fill the whole space under the roof with this. */
  fill: blockRef.optional(),
  /** Trim under the eaves (upside-down stairs are oriented automatically). */
  eaves: blockRef.optional(),
  /** Cap the ridge with this (slab/stairs/full). */
  ridge: blockRef.optional()
}).strict();
var archOp = z.object({
  type: z.literal("arch"),
  ...common,
  /** Bounding box of the opening; the longer horizontal side is the span, the other the depth. */
  from: vec3,
  to: vec3,
  block: blockRef,
  style: z.enum(["round", "pointed", "segmental", "flat"]).optional(),
  /** Rise of the curve above from.y (default: half the span for round). */
  rise: z.number().positive().optional(),
  /** Ring thickness. */
  width: z.number().int().positive().optional(),
  /** Carve the opening (air) under the arch. */
  cut: z.boolean().optional(),
  /** Fill above the arch ring up to to.y (spandrels). */
  fill: blockRef.optional()
}).strict();
var blocksOp = z.object({
  type: z.literal("blocks"),
  ...common,
  block: blockRef,
  at: z.array(vec3).min(1),
  /** Block entity data (chest items, sign text, …) for every placed block. */
  nbt: z.record(z.string(), z.unknown()).optional(),
  /** Each y counts from the ground at its x/z: 0 sits on the ground, -1 replaces its top. */
  ground: z.boolean().optional()
}).strict();
var layersOp = z.object({
  type: z.literal("layers"),
  ...common,
  origin: vec3,
  /**
   * xz: layers stack upward (rows = z, chars = x), like a floor plan.
   * xy: layers stack south (rows top->bottom = y, chars = x), like a front elevation.
   * zy: layers stack east (rows top->bottom = y, chars = z), like a side elevation.
   */
  plane: z.enum(["xz", "xy", "zy"]).optional(),
  /** Single character -> block. " " and "." are skipped unless mapped. */
  legend: z.record(z.string().length(1), blockRef),
  layers: z.array(z.array(z.string())).min(1)
}).strict();
var terrainOp = z.object({
  type: z.literal("terrain"),
  ...common,
  /** x/z extent; from.y is the base level. */
  from: vec3,
  to: vec3,
  shape: z.enum(["hills", "flat", "island", "mountain", "plateau"]).optional(),
  /** Mean surface height above from.y. */
  height: z.number().nonnegative().optional(),
  /** Noise amplitude in blocks. */
  amplitude: z.number().nonnegative().optional(),
  /** Feature size in blocks. */
  scale: z.number().positive().optional(),
  surface: blockRef.optional(),
  subsurface: blockRef.optional(),
  depth: z.number().int().nonnegative().optional(),
  core: blockRef.optional(),
  /** Fill below this y with water where the ground is lower. */
  waterLevel: z.number().int().optional(),
  water: blockRef.optional(),
  /** Fade heights to the base level near the edges. */
  edgeFalloff: z.boolean().optional(),
  seed: z.number().int().optional()
}).strict();
var treeOp = z.object({
  type: z.literal("tree"),
  ...common,
  /** Base of the trunk (the block above the ground). */
  at: vec3,
  kind: z.enum([
    "oak",
    "big_oak",
    "birch",
    "spruce",
    "pine",
    "dark_oak",
    "jungle",
    "acacia",
    "cherry",
    "willow",
    "palm",
    "dead",
    "bush",
    "fantasy"
  ]),
  height: z.number().int().positive().optional(),
  /** Canopy radius. */
  radius: z.number().positive().optional(),
  log: blockRef.optional(),
  leaves: blockRef.optional(),
  seed: z.number().int().optional(),
  /** at.y counts from the ground below at.x/at.z (0 = the trunk stands on the ground). */
  ground: z.boolean().optional()
}).strict();
var scatterOp = z.object({
  type: z.literal("scatter"),
  ...common,
  from: vec3,
  to: vec3,
  /** Place on top of these blocks (default: any solid block). */
  on: z.array(blockRef).optional(),
  /** Block to place (palette mixes work), or… */
  block: blockRef.optional(),
  /** …a component to place (randomly rotated), or a tree kind. */
  component: z.string().optional(),
  tree: treeOp.shape.kind.optional(),
  /** Probability per surface block (0–1). */
  density: z.number().min(0).max(1),
  /** Minimum distance between placements. */
  spacing: z.number().nonnegative().optional(),
  seed: z.number().int().optional()
}).strict();
var replaceOp = z.object({
  type: z.literal("replace"),
  ...common,
  /** Region (default: the whole build). */
  from: vec3.optional(),
  to: vec3.optional(),
  /** Blocks to replace; a bare name matches every state of that block. */
  target: z.union([blockRef, z.array(blockRef).min(1)]),
  block: blockRef,
  /** Probability per matching block (0–1), for weathering. */
  chance: z.number().min(0).max(1).optional(),
  seed: z.number().int().optional()
}).strict();
var groundBlocks = {
  /** Top block (default: the most common top block of the area, else grass_block). */
  surface: blockRef.optional(),
  /** Below the top, `depth` blocks deep (default: what the area has, else dirt). */
  subsurface: blockRef.optional(),
  depth: z.number().int().min(0).max(16).optional(),
  /** Deeper fill (default: what the area has, else stone). */
  core: blockRef.optional()
};
var flattenOp = z.object({
  type: z.literal("flatten"),
  ...common,
  /** x/z extent of the plot (y is ignored). */
  from: vec3,
  to: vec3,
  shape: z.enum(["box", "circle"]).optional(),
  /** Where you build on top: the ground's top block ends at level - 1 (default: the area's median). */
  level: z.number().int().optional(),
  /** Width of the slope that blends the plot into the surrounding ground (default 4). */
  blend: z.number().int().min(0).max(32).optional(),
  /** Remove trees, plants and anything else above the new ground inside the plot (default true). */
  clear: z.boolean().optional(),
  ...groundBlocks
}).strict();
var foundationOp = z.object({
  type: z.literal("foundation"),
  ...common,
  /** x/z footprint; the higher y is the foundation's top layer (usually -1, under a floor at 0). */
  from: vec3,
  to: vec3,
  block: blockRef,
  shape: z.enum(["box", "circle"]).optional(),
  /** solid fills the footprint down to the ground; pillars only corners, edges every `spacing`. */
  style: z.enum(["solid", "pillars"]).optional(),
  spacing: z.number().int().min(2).max(32).optional(),
  /** Blocks sunk into the ground below its surface (default 1). */
  depth: z.number().int().min(0).max(16).optional()
}).strict();
var pathOp = z.object({
  type: z.literal("path"),
  ...common,
  /** [x, z] points; the path follows the ground between them. */
  points: z.array(vec2).min(2),
  width: z.number().int().min(1).max(15).optional(),
  /** Replaces the ground's top block (default dirt_path, gravel before 1.17). */
  block: blockRef.optional(),
  /** Edge blocks mixed in at the sides (optional). */
  edge: blockRef.optional(),
  /** Remove plants on the path (default true). */
  clear: z.boolean().optional()
}).strict();
var scriptOp = z.object({
  type: z.literal("script"),
  ...common,
  /** JavaScript body. API: set, get, op, box, line, sphere, …, rand, noise, args. */
  code: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional()
}).strict();
var transformFields = {
  rotate: rotation.optional(),
  mirror: horizontalAxis.optional(),
  /** Copies: count total, each shifted by offset from the previous. */
  repeat: z.object({ count: z.number().int().positive().max(512), offset: vec3 }).strict().optional(),
  /** Also emit a mirrored copy across x = value and/or z = value (may be x.5). */
  symmetry: z.object({ x: z.number().optional(), z: z.number().optional() }).strict().optional()
};
var groupOp = z.lazy(
  () => z.object({
    type: z.literal("group"),
    ...common,
    operations: z.array(operationSchema),
    offset: vec3.optional(),
    ...transformFields
  }).strict()
);
var placeOp = z.object({
  type: z.literal("place"),
  ...common,
  component: z.string().min(1),
  at: vec3,
  /** Each copy stands on the ground below it: at.y counts from the ground (0 = on it). */
  ground: z.boolean().optional(),
  ...transformFields
}).strict();
var LEAF_SCHEMAS = {
  box: boxOp,
  line: lineOp,
  cylinder: cylinderOp,
  cone: coneOp,
  sphere: sphereOp,
  dome: domeOp,
  polygon: polygonOp,
  roof: roofOp,
  arch: archOp,
  blocks: blocksOp,
  layers: layersOp,
  terrain: terrainOp,
  tree: treeOp,
  scatter: scatterOp,
  replace: replaceOp,
  flatten: flattenOp,
  foundation: foundationOp,
  path: pathOp,
  script: scriptOp,
  place: placeOp
};
var OPERATION_TYPES = [...Object.keys(LEAF_SCHEMAS), "group"];
var operationSchema = z.lazy(
  () => z.object({ type: z.string() }).passthrough().superRefine((value, ctx) => {
    const schema = value.type === "group" ? groupOp : LEAF_SCHEMAS[value.type];
    if (!schema) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["type"],
        message: `Unknown operation type "${value.type}". Use one of: ${OPERATION_TYPES.join(", ")}.`
      });
      return;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue(issue);
    }
  })
);
var paletteEntrySchema = z.union([
  blockRef,
  z.object({
    /** Weighted random mix: { "stone_bricks": 6, "cracked_stone_bricks": 2 }. */
    mix: z.record(blockRef, z.number().positive()),
    /** Clump size in blocks (1 = per-block noise, 4 = patches). */
    scale: z.number().positive().optional(),
    seed: z.number().int().optional()
  }).strict(),
  z.object({
    gradient: z.object({
      axis,
      from: z.number(),
      to: z.number(),
      /** Blocks from the `from` end to the `to` end. */
      blocks: z.array(blockRef).min(2),
      /** 0–1: how much the bands dither into each other. */
      jitter: z.number().min(0).max(1).optional()
    }).strict()
  }).strict()
]);
var componentSchema = z.object({
  description: z.string().optional(),
  operations: z.array(operationSchema)
}).strict();
var tickCount = z.union([z.number().int().nonnegative().max(1e6), z.string().min(1)]);
var circuitIoSchema = z.object({
  at: z.union([vec3, z.array(vec3).min(1).max(64)]),
  /** Input: place this block for 1 and restore the original for 0 (e.g. "redstone_block"). */
  as: blockRef.optional(),
  /** Output: "bit" (0/1, default), "power" (0–15) or "block" (1 when a block stands there). */
  read: z.enum(["bit", "power", "block"]).optional()
}).strict();
var ioValue = z.union([z.number(), z.boolean(), z.string().min(1)]);
var ioName = z.string().regex(/^[A-Za-z_]\w*$/, "names are letters, digits and _");
var STEP_SCHEMAS = {
  set: z.object({ set: z.record(ioName, ioValue) }).strict(),
  pulse: z.object({ pulse: z.record(ioName, tickCount) }).strict(),
  press: z.object({ press: z.union([ioName, z.array(ioName).min(1)]) }).strict(),
  wait: z.object({ wait: tickCount }).strict(),
  settle: z.object({ settle: z.union([z.literal(true), tickCount]) }).strict(),
  measure: z.object({
    measure: ioName,
    ticks: tickCount,
    expect: z.object({ period: z.number(), high: z.number(), pulses: z.number().int() }).partial().strict().optional()
  }).strict(),
  expect: z.object({
    expect: z.union([z.record(ioName, ioValue), z.string().min(1)]),
    within: tickCount.optional(),
    for: tickCount.optional()
  }).strict(),
  log: z.object({ log: z.union([ioName, z.array(ioName).min(1)]) }).strict(),
  use: z.object({ use: vec3 }).strict(),
  place: z.object({ place: z.object({ at: vec3, block: blockRef }).strict() }).strict(),
  break: z.object({ break: vec3 }).strict()
};
var CIRCUIT_STEPS = Object.keys(STEP_SCHEMAS);
var circuitStepSchema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  const key = CIRCUIT_STEPS.find((k) => k in value);
  const schema = key ? STEP_SCHEMAS[key] : void 0;
  if (!schema) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Unknown step. Use one of: ${CIRCUIT_STEPS.map((k) => `{"${k}": \u2026}`).join(", ")}.`
    });
    return;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) for (const issue of parsed.error.issues) ctx.addIssue(issue);
});
var circuitTestSchema = z.object({
  name: z.string().min(1),
  steps: z.array(circuitStepSchema).min(1),
  /** Run once per combination: {"A": [0, 15]} is every A from 0 to 15. */
  forAll: z.record(
    ioName,
    z.union([
      z.tuple([z.number().int(), z.number().int()]),
      z.object({ values: z.array(z.number().int()).min(1) }).strict()
    ])
  ).optional(),
  samples: z.number().int().positive().max(1e5).optional(),
  seed: z.number().int().optional(),
  trace: z.array(ioName).optional()
}).strict();
var circuitSchema = z.object({
  inputs: z.record(ioName, circuitIoSchema).optional(),
  outputs: z.record(ioName, circuitIoSchema).optional(),
  tests: z.array(circuitTestSchema).optional(),
  /** Ticks power-on may take before the circuit counts as never resting (default 1200). */
  settleTicks: z.number().int().positive().max(1e5).optional()
}).strict();
var buildSpecSchema = z.object({
  $schema: z.string().optional(),
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  /** Target Minecraft Java version, e.g. "1.21.4", "1.20.1", "1.12.2", "26.1". */
  minecraftVersion: z.string().min(1),
  /** Optional hard bounds: blocks outside 0..size-1 are dropped (with a warning). */
  size: z.object({
    x: z.number().int().positive(),
    y: z.number().int().positive(),
    z: z.number().int().positive()
  }).strict().optional(),
  /** Point that lands at the player's feet on //paste (default: bottom center). */
  anchor: vec3.optional(),
  seed: z.number().int().optional(),
  palette: z.record(z.string().min(1), paletteEntrySchema).optional(),
  components: z.record(z.string().min(1), componentSchema).optional(),
  operations: z.array(operationSchema),
  /** A redstone circuit: named inputs/outputs and tests the simulator runs on every build. */
  circuit: circuitSchema.optional(),
  /**
   * Build on a piece of the player's world or of a schematic, imported with import_site (or the
   * viewer's Import). Coordinates are relative to the site's origin: (0, 0, 0) is the block
   * above the ground at the point the player chose.
   */
  site: z.object({ id: z.string().min(1) }).strict().optional(),
  metadata: z.object({
    prompt: z.string().optional(),
    style: z.string().optional(),
    notes: z.array(z.string()).optional(),
    author: z.string().optional()
  }).passthrough().optional()
}).strict();

// packages/build-spec/src/validateBuildSpec.ts
function formatPath(path2) {
  let out = "";
  for (const p of path2) out += typeof p === "number" ? `[${p}]` : out ? `.${p}` : p;
  return out;
}
function validateBuildSpec(input) {
  const parsed = buildSpecSchema.safeParse(input);
  if (parsed.success) {
    return { success: true, data: parsed.data, errors: [] };
  }
  const seen = /* @__PURE__ */ new Set();
  const errors = [];
  for (const issue of parsed.error.issues) {
    const path2 = formatPath(issue.path);
    let message = issue.message;
    if (issue.code === "unrecognized_keys") {
      message = `unknown field(s) ${issue.keys.map((k) => `"${k}"`).join(", ")}`;
    } else if (issue.code === "invalid_type" && issue.expected === "array" && issue.received === "object") {
      message = "expected an array like [x, y, z], received an object";
    }
    const line2 = path2 ? `${path2}: ${message}` : message;
    if (!seen.has(line2)) {
      seen.add(line2);
      errors.push(line2);
    }
  }
  return { success: false, errors: errors.slice(0, 40) };
}

// packages/build-spec/src/examples.ts
var medievalCottage = {
  name: "Medieval Cottage",
  minecraftVersion: "1.21.4",
  palette: {
    plinth: { mix: { cobblestone: 6, mossy_cobblestone: 2, andesite: 1 }, scale: 2 },
    infill: { mix: { white_terracotta: 5, calcite: 2 }, scale: 2 },
    post: "stripped_spruce_log",
    roof: { mix: { dark_oak_stairs: 4, spruce_stairs: 1 }, scale: 3 },
    flowers: {
      mix: { short_grass: 8, poppy: 1, dandelion: 1, oxeye_daisy: 1, cornflower: 1, fern: 2 }
    }
  },
  operations: [
    {
      id: "ground",
      type: "terrain",
      from: [-8, -3, -8],
      to: [18, -3, 15],
      shape: "flat",
      height: 2,
      edgeFalloff: false
    },
    { id: "path", type: "box", from: [4, -1, 7], to: [6, -1, 15], block: "dirt_path" },
    { id: "plinth", type: "box", from: [0, 0, 0], to: [10, 0, 6], block: "plinth" },
    { id: "walls", type: "box", from: [0, 1, 0], to: [10, 4, 6], block: "infill", walls: true },
    {
      id: "frame",
      type: "group",
      operations: [
        {
          type: "blocks",
          block: "post",
          at: [
            [0, 1, 0],
            [0, 2, 0],
            [0, 3, 0],
            [10, 1, 0],
            [10, 2, 0],
            [10, 3, 0],
            [0, 1, 6],
            [0, 2, 6],
            [0, 3, 6],
            [10, 1, 6],
            [10, 2, 6],
            [10, 3, 6],
            [5, 1, 0],
            [5, 2, 0],
            [5, 3, 0]
          ]
        },
        { type: "line", from: [0, 4, 0], to: [10, 4, 0], block: "post[axis=x]" },
        { type: "line", from: [0, 4, 6], to: [10, 4, 6], block: "post[axis=x]" },
        { type: "line", from: [0, 4, 0], to: [0, 4, 6], block: "post[axis=z]" },
        { type: "line", from: [10, 4, 0], to: [10, 4, 6], block: "post[axis=z]" }
      ]
    },
    {
      id: "windows",
      type: "group",
      symmetry: { z: 3 },
      operations: [
        { type: "box", from: [2, 2, 6], to: [3, 3, 6], block: "glass_pane" },
        { type: "box", from: [7, 2, 6], to: [8, 3, 6], block: "glass_pane" },
        {
          type: "blocks",
          block: "spruce_trapdoor[open=true,facing=south,half=top]",
          at: [
            [1, 2, 7],
            [1, 3, 7],
            [4, 2, 7],
            [4, 3, 7],
            [6, 2, 7],
            [6, 3, 7],
            [9, 2, 7],
            [9, 3, 7]
          ]
        },
        {
          type: "blocks",
          block: "spruce_trapdoor[facing=north,half=top]",
          at: [
            [2, 1, 7],
            [3, 1, 7],
            [7, 1, 7],
            [8, 1, 7]
          ]
        }
      ]
    },
    { id: "door", type: "blocks", block: "spruce_door[facing=north]", at: [[5, 1, 6]] },
    {
      id: "roof",
      type: "roof",
      shape: "gable",
      from: [0, 5, 0],
      to: [10, 5, 6],
      block: "roof",
      overhang: 1,
      gable: "spruce_planks",
      eaves: "spruce_stairs"
    },
    { id: "chimney", type: "box", from: [11, 0, 2], to: [12, 10, 3], block: "bricks" },
    {
      id: "chimney_cap",
      type: "blocks",
      block: "campfire[lit=true,signal_fire=false]",
      at: [[11, 11, 2]]
    },
    { id: "tree_west", type: "tree", kind: "oak", at: [-5, 0, 10], seed: 4 },
    { id: "tree_east", type: "tree", kind: "big_oak", at: [15, 0, -4], seed: 9 },
    {
      id: "flowers",
      type: "scatter",
      from: [-8, -1, -8],
      to: [18, 0, 15],
      on: ["grass_block"],
      block: "flowers",
      density: 0.18
    }
  ],
  metadata: { style: "medieval", prompt: "a cozy timber-framed cottage with a dark oak roof" }
};
var stoneWatchtower = {
  name: "Stone Watchtower",
  minecraftVersion: "1.21.4",
  palette: {
    masonry: {
      mix: { stone_bricks: 6, cracked_stone_bricks: 2, mossy_stone_bricks: 1, andesite: 1 },
      scale: 2
    },
    base: { mix: { cobblestone: 3, mossy_cobblestone: 2, cobbled_deepslate: 1 }, scale: 2 }
  },
  operations: [
    { id: "plinth", type: "cylinder", center: [0, 0, 0], radius: 5, height: 2, block: "base" },
    {
      id: "shaft",
      type: "cylinder",
      center: [0, 2, 0],
      radius: 4,
      height: 14,
      block: "masonry",
      hollow: true
    },
    {
      id: "slits",
      type: "group",
      repeat: { count: 1, offset: [0, 0, 0] },
      symmetry: { x: 0, z: 0 },
      operations: [
        { type: "box", from: [0, 6, -4], to: [0, 8, -4], block: "air" },
        { type: "box", from: [-4, 11, 0], to: [-4, 13, 0], block: "air" }
      ]
    },
    {
      id: "machicolations",
      type: "script",
      code: [
        "const r = 5;",
        "for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) {",
        "  const d = Math.hypot(x, z);",
        "  if (d >= r + 0.5 || d < r - 0.5) continue;",
        '  const facing = Math.abs(x) >= Math.abs(z) ? (x > 0 ? "west" : "east") : (z > 0 ? "north" : "south");',
        "  set(x, 15, z, `stone_brick_stairs[half=top,facing=${facing}]`);",
        '  set(x, 16, z, "masonry");',
        '  if ((x + z) % 2 === 0) set(x, 17, z, "masonry");',
        "}"
      ].join("\n")
    },
    {
      id: "floor",
      type: "cylinder",
      center: [0, 16, 0],
      radius: 4,
      height: 1,
      block: "spruce_planks"
    },
    {
      id: "roof",
      type: "roof",
      shape: "cone",
      center: [0, 18, 0],
      radius: 3,
      block: "deepslate_tile_stairs",
      pitch: 2,
      overhang: 1,
      ridge: "lightning_rod"
    }
  ],
  metadata: { style: "medieval" }
};
var exampleSpecs = {
  [medievalCottage.name]: medievalCottage,
  [stoneWatchtower.name]: stoneWatchtower
};

// packages/block-compiler/src/transform.ts
var Transform = class _Transform {
  constructor(a, b, c, d, tx, ty, tz) {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.tx = tx;
    this.ty = ty;
    this.tz = tz;
  }
  a;
  b;
  c;
  d;
  tx;
  ty;
  tz;
  static IDENTITY = new _Transform(1, 0, 0, 1, 0, 0, 0);
  static translate(x, y, z3) {
    return new _Transform(1, 0, 0, 1, x, y, z3);
  }
  /** Clockwise as seen from above: east -> south -> west -> north. */
  static rotate(degrees) {
    switch ((degrees % 360 + 360) % 360) {
      case 90:
        return new _Transform(0, -1, 1, 0, 0, 0, 0);
      case 180:
        return new _Transform(-1, 0, 0, -1, 0, 0, 0);
      case 270:
        return new _Transform(0, 1, -1, 0, 0, 0, 0);
      default:
        return _Transform.IDENTITY;
    }
  }
  /** Mirror across a plane: axis "x" flips x (east <-> west) around x = center. */
  static mirror(axis2, center = 0) {
    return axis2 === "x" ? new _Transform(-1, 0, 0, 1, 2 * center, 0, 0) : new _Transform(1, 0, 0, -1, 0, 0, 2 * center);
  }
  /** this ∘ other: apply `other` first, then this. */
  compose(other) {
    return new _Transform(
      this.a * other.a + this.b * other.c,
      this.a * other.b + this.b * other.d,
      this.c * other.a + this.d * other.c,
      this.c * other.b + this.d * other.d,
      this.a * other.tx + this.b * other.tz + this.tx,
      other.ty + this.ty,
      this.c * other.tx + this.d * other.tz + this.tz
    );
  }
  get isIdentityLinear() {
    return this.a === 1 && this.b === 0 && this.c === 0 && this.d === 1;
  }
  /** Index 0..7 of the linear part, used to cache transformed block states. */
  get linearKey() {
    return D4_KEYS.get(`${this.a},${this.b},${this.c},${this.d}`) ?? 0;
  }
  get mirrored() {
    return this.a * this.d - this.b * this.c < 0;
  }
  /** Transform a horizontal direction vector. */
  dir(dx, dz) {
    return [this.a * dx + this.b * dz, this.c * dx + this.d * dz];
  }
};
var D4_KEYS = /* @__PURE__ */ new Map([
  ["1,0,0,1", 0],
  ["0,-1,1,0", 1],
  ["-1,0,0,-1", 2],
  ["0,1,-1,0", 3],
  ["-1,0,0,1", 4],
  ["1,0,0,-1", 5],
  ["0,1,1,0", 6],
  ["0,-1,-1,0", 7]
]);
var DIR_VEC = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0]
};
function vecToDir(dx, dz) {
  if (dx > 0) return "east";
  if (dx < 0) return "west";
  if (dz > 0) return "south";
  return "north";
}
function mapDir(t, dir) {
  const v = DIR_VEC[dir];
  if (!v) return dir;
  const [x, z3] = t.dir(v[0], v[1]);
  return vecToDir(x, z3);
}
var SWAP_LR = {
  left: "right",
  right: "left",
  inner_left: "inner_right",
  inner_right: "inner_left",
  outer_left: "outer_right",
  outer_right: "outer_left"
};
function mapRailShape(t, shape) {
  if (shape.startsWith("ascending_")) return `ascending_${mapDir(t, shape.slice(10))}`;
  const parts2 = shape.split("_").map((p) => mapDir(t, p));
  const set = new Set(parts2);
  if (set.has("north") && set.has("south")) return "north_south";
  if (set.has("east") && set.has("west")) return "east_west";
  const ns = set.has("north") ? "north" : "south";
  const ew = set.has("east") ? "east" : "west";
  return `${ns}_${ew}`;
}
function transformProps(t, name, props) {
  if (t.isIdentityLinear) return props;
  const out = {};
  const swapsAxes = t.a === 0;
  for (const [key, value] of Object.entries(props)) {
    const dirKey = DIR_VEC[key] ? mapDir(t, key) : null;
    if (dirKey) {
      out[dirKey] = value;
      continue;
    }
    switch (key) {
      case "facing":
      case "horizontal_facing":
        out[key] = mapDir(t, value);
        break;
      case "axis":
        out[key] = swapsAxes && value !== "y" ? value === "x" ? "z" : "x" : value;
        break;
      case "rotation": {
        const r = Number(value);
        const phi = r * Math.PI / 8;
        const [vx, vz] = t.dir(-Math.sin(phi), Math.cos(phi));
        const r2 = Math.round(Math.atan2(-vx, vz) * 8 / Math.PI);
        out[key] = String((r2 % 16 + 16) % 16);
        break;
      }
      case "shape":
        if (name.includes("rail")) out[key] = mapRailShape(t, value);
        else out[key] = t.mirrored ? SWAP_LR[value] ?? value : value;
        break;
      case "hinge":
        out[key] = t.mirrored ? SWAP_LR[value] ?? value : value;
        break;
      case "type":
        out[key] = name.includes("chest") && t.mirrored ? SWAP_LR[value] ?? value : value;
        break;
      case "orientation":
        out[key] = value.split("_").map((p) => mapDir(t, p)).join("_");
        break;
      default:
        out[key] = value;
    }
  }
  return out;
}

// packages/block-compiler/src/palette.ts
var AIR_STATE = "minecraft:air";
var FLAG_CONNECT = 1;
var FLAG_STAIR_SHAPE = 2;
var FLAG_COMPLETE = 4;
var FLAG_REDSTONE = 8;
var SIDES = ["north", "east", "south", "west"];
function connectsLikeFence(cat, name) {
  const v = cat.propValues(name, "north");
  if (!v) return false;
  return name.endsWith("_fence") || name.endsWith("_wall") || name.endsWith("_pane") || name.endsWith("_bars") || name === "iron_bars" || name === "glass_pane";
}
var InternalPalette = class {
  constructor(catalog) {
    this.catalog = catalog;
  }
  catalog;
  entries = [{ state: AIR_STATE, name: "air", props: {}, flags: 0 }];
  index = /* @__PURE__ */ new Map([[`${AIR_STATE}|0`, 0]]);
  transformed = /* @__PURE__ */ new Map();
  /** Register a normalized state; `explicit` lists properties the author set by hand. */
  add(name, props, explicit) {
    let flags = 0;
    const ex = new Set(explicit);
    if (connectsLikeFence(this.catalog, name) && !SIDES.some((s) => ex.has(s))) {
      flags |= FLAG_CONNECT;
    }
    if (name.endsWith("_stairs") && !ex.has("shape")) flags |= FLAG_STAIR_SHAPE;
    if (name === "redstone_wire" && !SIDES.some((s) => ex.has(s))) flags |= FLAG_REDSTONE;
    if (name === "repeater" && !ex.has("locked")) flags |= FLAG_REDSTONE;
    if (props.half === "lower" && "half" in props || props.part === "foot")
      flags |= FLAG_COMPLETE;
    return this.addRaw(name, props, flags);
  }
  addRaw(name, props, flags) {
    if (name === "air") return 0;
    const state = stringifyState(name, props);
    const key = `${state}|${flags}`;
    const existing = this.index.get(key);
    if (existing !== void 0) return existing;
    const id = this.entries.length;
    if (id > 65e3) throw new Error("Too many distinct block states (over 65000).");
    this.entries.push({ state, name, props, flags });
    this.index.set(key, id);
    return id;
  }
  get(id) {
    return this.entries[id];
  }
  /** The id of `id` rotated/mirrored by `t` (cached per transform kind). */
  transform(id, t) {
    if (id === 0 || t.isIdentityLinear) return id;
    const key = id * 8 + t.linearKey;
    const hit = this.transformed.get(key);
    if (hit !== void 0) return hit;
    const e = this.get(id);
    const props = transformProps(t, e.name, e.props);
    const out = this.addRaw(e.name, props, e.flags);
    this.transformed.set(key, out);
    return out;
  }
};

// packages/block-compiler/src/autoStates.ts
var SIDES2 = ["north", "east", "south", "west"];
var OPPOSITE = {
  north: "south",
  south: "north",
  east: "west",
  west: "east"
};
var CW = {
  north: "east",
  east: "south",
  south: "west",
  west: "north"
};
var CCW = {
  north: "west",
  west: "south",
  south: "east",
  east: "north"
};
function completeMultiBlocks(volume, palette) {
  const todo = [];
  volume.forEach((x, y, z3, id, prov) => {
    if (palette.get(id).flags & FLAG_COMPLETE) todo.push([x, y, z3, id, prov]);
  });
  for (const [x, y, z3, id, prov] of todo) {
    const e = palette.get(id);
    const claims = e.name.endsWith("_door") || e.name.endsWith("_bed");
    if (e.props.half === "lower") {
      const above = volume.get(x, y + 1, z3);
      if (above !== 0 && (!claims || palette.get(above).name === e.name)) continue;
      volume.set(x, y + 1, z3, palette.addRaw(e.name, { ...e.props, half: "upper" }, 0), prov);
    } else if (e.props.part === "foot") {
      const v = DIR_VEC[e.props.facing];
      if (!v) continue;
      const head = volume.get(x + v[0], y, z3 + v[1]);
      if (head !== 0 && palette.get(head).name === e.name) continue;
      volume.set(
        x + v[0],
        y,
        z3 + v[1],
        palette.addRaw(e.name, { ...e.props, part: "head" }, 0),
        prov
      );
    }
  }
}
var CONNECT_EXCEPTIONS = /leaves$|^barrier$|pumpkin$|^jack_o_lantern$|^melon$|shulker_box$/;
var WALL_POST_OVERRIDE = /torch$|lantern$|_sign$|banner$|pressure_plate$|^end_rod$|lightning_rod$|_head$|_skull$|candle$/;
function kindOf(name) {
  if (name.endsWith("_fence_gate")) return "gate";
  if (name === "nether_brick_fence") return "nether_fence";
  if (name.endsWith("_fence")) return "fence";
  if (name.endsWith("_wall")) return "wall";
  if (name.endsWith("_pane") || name.endsWith("_bars") || name === "iron_bars") return "pane";
  return "other";
}
function applyAutoStates(vol, entries, catalog) {
  const { sizeX, sizeY, sizeZ } = vol;
  const original = vol.data.slice();
  const entryAt = (x, y, z3) => {
    if (x < 0 || y < 0 || z3 < 0 || x >= sizeX || y >= sizeY || z3 >= sizeZ) return null;
    const id = original[x + sizeX * (z3 + sizeZ * y)];
    return id === 0 ? null : entries[id] ?? null;
  };
  const kinds = entries.map((e) => kindOf(e.name));
  const full = entries.map((e) => catalog.isFullCube(e.name) && !CONNECT_EXCEPTIONS.test(e.name));
  const kindAt = (x, y, z3) => {
    if (x < 0 || y < 0 || z3 < 0 || x >= sizeX || y >= sizeY || z3 >= sizeZ) return null;
    const id = original[x + sizeX * (z3 + sizeZ * y)];
    return id === 0 ? null : kinds[id] ?? null;
  };
  const fullAt = (x, y, z3) => {
    if (x < 0 || y < 0 || z3 < 0 || x >= sizeX || y >= sizeY || z3 >= sizeZ) return false;
    return full[original[x + sizeX * (z3 + sizeZ * y)]] ?? false;
  };
  const gateConnects = (gate, toward) => {
    const f = gate.props.facing;
    if (!f) return false;
    return toward === CW[f] || toward === CCW[f];
  };
  const cache = /* @__PURE__ */ new Map();
  const write = (i2, e, props) => {
    const state = stringifyState(e.name, props);
    if (state === e.state) return;
    let id = cache.get(state);
    if (id === void 0) {
      id = vol.idFor(state);
      cache.set(state, id);
    }
    vol.data[i2] = id;
  };
  let i = 0;
  for (let y = 0; y < sizeY; y++) {
    for (let z3 = 0; z3 < sizeZ; z3++) {
      for (let x = 0; x < sizeX; x++, i++) {
        const id = original[i];
        if (id === 0) continue;
        const e = entries[id];
        const kind = kinds[id];
        if (e.flags & FLAG_CONNECT) {
          const props = { ...e.props };
          const conn = {
            north: false,
            east: false,
            south: false,
            west: false
          };
          for (const side of SIDES2) {
            const [dx, dz] = DIR_VEC[side];
            const nk = kindAt(x + dx, y, z3 + dz);
            const ne = entryAt(x + dx, y, z3 + dz);
            let c = false;
            if (nk && ne) {
              if (kind === "fence" || kind === "nether_fence") {
                c = nk === kind || nk === "gate" && gateConnects(ne, OPPOSITE[side]) || fullAt(x + dx, y, z3 + dz);
              } else if (kind === "wall") {
                c = nk === "wall" || nk === "pane" || nk === "gate" && gateConnects(ne, OPPOSITE[side]) || fullAt(x + dx, y, z3 + dz);
              } else if (kind === "pane") {
                c = nk === "pane" || nk === "wall" || fullAt(x + dx, y, z3 + dz);
              }
            }
            conn[side] = c;
          }
          if (kind === "wall") {
            const above = entryAt(x, y + 1, z3);
            const aboveFull = fullAt(x, y + 1, z3) || kindAt(x, y + 1, z3) === "wall";
            const enumSides = (catalog.propValues(e.name, "north") ?? []).includes("low");
            for (const side of SIDES2) {
              props[side] = enumSides ? conn[side] ? aboveFull ? "tall" : "low" : "none" : String(conn[side]);
            }
            const straight = conn.north && conn.south && !conn.east && !conn.west || conn.east && conn.west && !conn.north && !conn.south;
            const forced = above ? WALL_POST_OVERRIDE.test(above.name) || kindAt(x, y + 1, z3) === "wall" && above.props.up === "true" : false;
            if ("up" in props) props.up = String(!straight || forced);
          } else {
            for (const side of SIDES2) props[side] = String(conn[side]);
          }
          write(i, e, props);
          continue;
        }
        if (kind === "gate" && "in_wall" in e.props) {
          const f = e.props.facing;
          const [ax, az] = DIR_VEC[CW[f] ?? "east"];
          const inWall = kindAt(x + ax, y, z3 + az) === "wall" || kindAt(x - ax, y, z3 - az) === "wall";
          write(i, e, { ...e.props, in_wall: String(inWall) });
          continue;
        }
        if (e.flags & FLAG_STAIR_SHAPE) {
          const shape = stairShape(e, x, y, z3, entryAt);
          write(i, e, { ...e.props, shape });
          continue;
        }
        if ("snowy" in e.props) {
          const above = entryAt(x, y + 1, z3);
          const snowy = !!above && (above.name === "snow" || above.name === "snow_block" || above.name === "powder_snow");
          write(i, e, { ...e.props, snowy: String(snowy) });
        }
      }
    }
  }
}
function isStairs(e) {
  return !!e && e.name.endsWith("_stairs");
}
function stairShape(e, x, y, z3, entryAt) {
  const facing = e.props.facing;
  const half = e.props.half;
  const rel = (d) => {
    const [dx, dz] = DIR_VEC[d];
    return entryAt(x + dx, y, z3 + dz);
  };
  const axisOf2 = (d) => d === "east" || d === "west" ? "x" : "z";
  const canTakeShape = (face) => {
    const n = rel(face);
    return !isStairs(n) || n.props.facing !== facing || n.props.half !== half;
  };
  const behind = rel(facing);
  if (isStairs(behind) && behind.props.half === half) {
    const d1 = behind.props.facing;
    if (axisOf2(d1) !== axisOf2(facing) && canTakeShape(OPPOSITE[d1])) {
      return d1 === CCW[facing] ? "outer_left" : "outer_right";
    }
  }
  const front = rel(OPPOSITE[facing]);
  if (isStairs(front) && front.props.half === half) {
    const d2 = front.props.facing;
    if (axisOf2(d2) !== axisOf2(facing) && canTakeShape(d2)) {
      return d2 === CCW[facing] ? "inner_left" : "inner_right";
    }
  }
  return "straight";
}

// packages/redstone/src/blocks.ts
var K = {
  AIR: 0,
  SOLID: 1,
  WIRE: 2,
  TORCH: 3,
  WALL_TORCH: 4,
  REPEATER: 5,
  COMPARATOR: 6,
  LEVER: 7,
  BUTTON: 8,
  PLATE: 9,
  WEIGHTED_PLATE: 10,
  REDSTONE_BLOCK: 11,
  LAMP: 12,
  PISTON: 13,
  PISTON_HEAD: 14,
  MOVING_PISTON: 15,
  OBSERVER: 16,
  TARGET: 17,
  NOTE_BLOCK: 18,
  DOOR: 19,
  TRAPDOOR: 20,
  FENCE_GATE: 21,
  DISPENSER: 22,
  HOPPER: 23,
  COPPER_BULB: 24,
  TNT: 25,
  POWERED_RAIL: 26,
  RAIL: 27,
  DAYLIGHT: 28,
  TRIPWIRE_HOOK: 29,
  LECTERN: 30,
  TRAPPED_CHEST: 31,
  SCULK_SENSOR: 32,
  LIGHTNING_ROD: 33,
  CRAFTER: 34,
  BELL: 35,
  /** Sand, gravel, concrete powder, anvils, dragon egg, suspicious sand and gravel. */
  FALLING: 36,
  POINTED_DRIPSTONE: 37,
  /** Water and lava blocks. */
  LIQUID: 38
};
function kindOf2(name) {
  switch (name) {
    case "air":
    case "cave_air":
    case "void_air":
      return K.AIR;
    case "redstone_wire":
      return K.WIRE;
    case "redstone_torch":
      return K.TORCH;
    case "redstone_wall_torch":
      return K.WALL_TORCH;
    case "repeater":
      return K.REPEATER;
    case "comparator":
      return K.COMPARATOR;
    case "lever":
      return K.LEVER;
    case "light_weighted_pressure_plate":
    case "heavy_weighted_pressure_plate":
      return K.WEIGHTED_PLATE;
    case "redstone_block":
      return K.REDSTONE_BLOCK;
    case "redstone_lamp":
      return K.LAMP;
    case "piston":
    case "sticky_piston":
      return K.PISTON;
    case "piston_head":
      return K.PISTON_HEAD;
    case "moving_piston":
      return K.MOVING_PISTON;
    case "observer":
      return K.OBSERVER;
    case "target":
      return K.TARGET;
    case "note_block":
      return K.NOTE_BLOCK;
    case "dispenser":
    case "dropper":
      return K.DISPENSER;
    case "hopper":
      return K.HOPPER;
    case "tnt":
      return K.TNT;
    case "powered_rail":
    case "activator_rail":
      return K.POWERED_RAIL;
    case "rail":
    case "detector_rail":
      return K.RAIL;
    case "daylight_detector":
      return K.DAYLIGHT;
    case "tripwire_hook":
      return K.TRIPWIRE_HOOK;
    case "lectern":
      return K.LECTERN;
    case "trapped_chest":
      return K.TRAPPED_CHEST;
    case "sculk_sensor":
    case "calibrated_sculk_sensor":
      return K.SCULK_SENSOR;
    case "crafter":
      return K.CRAFTER;
    case "bell":
      return K.BELL;
    case "water":
    case "lava":
      return K.LIQUID;
    case "pointed_dripstone":
      return K.POINTED_DRIPSTONE;
    case "sand":
    case "red_sand":
    case "gravel":
    case "suspicious_sand":
    case "suspicious_gravel":
    case "anvil":
    case "chipped_anvil":
    case "damaged_anvil":
    case "dragon_egg":
      return K.FALLING;
  }
  if (name.endsWith("_concrete_powder")) return K.FALLING;
  if (name.endsWith("_button")) return K.BUTTON;
  if (name.endsWith("_pressure_plate")) return K.PLATE;
  if (name.endsWith("_trapdoor")) return K.TRAPDOOR;
  if (name.endsWith("_door")) return K.DOOR;
  if (name.endsWith("_fence_gate")) return K.FENCE_GATE;
  if (name.endsWith("copper_bulb")) return K.COPPER_BULB;
  if (name.endsWith("lightning_rod")) return K.LIGHTNING_ROD;
  return K.SOLID;
}
function isSignalSourceKind(kind, name) {
  switch (kind) {
    case K.WIRE:
    case K.TORCH:
    case K.WALL_TORCH:
    case K.REPEATER:
    case K.COMPARATOR:
    case K.LEVER:
    case K.BUTTON:
    case K.PLATE:
    case K.WEIGHTED_PLATE:
    case K.REDSTONE_BLOCK:
    case K.OBSERVER:
    case K.TARGET:
    case K.DAYLIGHT:
    case K.TRIPWIRE_HOOK:
    case K.LECTERN:
    case K.TRAPPED_CHEST:
    case K.SCULK_SENSOR:
    case K.LIGHTNING_ROD:
      return true;
    case K.RAIL:
      return name === "detector_rail";
    default:
      return false;
  }
}
var NOT_CONDUCTIVE = /(^|_)glass$|_leaves$|^ice$|^frosted_ice$|^glowstone$|^sea_lantern$|^beacon$|^redstone_block$|^observer$|^tnt$|^moving_piston$|^(sticky_)?piston$|^structure_void$|^light$|copper_bulb$|copper_grate$/;
var NO_SUPPORT = /_leaves$/;
var CONDUCTIVE_ANYWAY = /^soul_sand$|^mud$/;
var STURDY_TOP_ANYWAY = /^(sticky_)?piston$|^soul_sand$|^mud$|^dirt_path$|^farmland$|^observer$/;
var CENTER_TOP = /_fence$|_wall$|^iron_bars$|_pane$|^chain$|^iron_chain$|_chain$|^lantern$/;
function blockTraits(name, isFullCube) {
  const kind = kindOf2(name);
  const full = kind !== K.AIR && isFullCube(name);
  const conductor = kind !== K.AIR && kind !== K.PISTON && kind !== K.REDSTONE_BLOCK && kind !== K.OBSERVER && (full && !NOT_CONDUCTIVE.test(name) || CONDUCTIVE_ANYWAY.test(name));
  const support = !NO_SUPPORT.test(name);
  const sturdyTop = support && (full || STURDY_TOP_ANYWAY.test(name));
  return {
    name,
    kind,
    conductor,
    sturdyTop,
    sturdySide: support && (full || kind === K.PISTON || kind === K.OBSERVER),
    centerTop: sturdyTop || CENTER_TOP.test(name),
    signalSource: isSignalSourceKind(kind, name)
  };
}
function stateTraits(base, props) {
  const n = base.name;
  if (n.endsWith("_slab")) {
    if (props.type === "double")
      return { ...base, conductor: true, sturdyTop: true, sturdySide: true, centerTop: true };
    if (props.type === "top") return { ...base, sturdyTop: true, centerTop: true };
  } else if (n.endsWith("_stairs") && props.half === "top") {
    return { ...base, sturdyTop: true, centerTop: true };
  } else if (base.kind === K.PISTON && props.extended === "true") {
    return { ...base, sturdyTop: false, sturdySide: false, centerTop: false };
  } else if (n === "snow" && props.layers === "8") {
    return { ...base, sturdyTop: true, centerTop: true };
  }
  return base;
}
var PUSH = { NORMAL: 0, DESTROY: 1, BLOCK: 2, PUSH_ONLY: 3 };
var IMMOVABLE = /^(obsidian|crying_obsidian|respawn_anchor|reinforced_deepslate|bedrock|barrier|end_portal_frame|end_portal|end_gateway|nether_portal|command_block|chain_command_block|repeating_command_block|structure_block|jigsaw|light|grindstone|piston_head|moving_piston|enchanting_table|ender_chest|lodestone|anvil|chipped_anvil|damaged_anvil|beacon|conduit|spawner|trial_spawner|vault|test_block|test_instance_block)$/;
var BLOCK_ENTITY = /(^|_)(chest|furnace|smoker|hopper|dispenser|dropper|barrel|brewing_stand|jukebox|lectern|beehive|bee_nest|campfire|sign|hanging_sign|banner|bed|head|skull|daylight_detector|comparator|enchanting_table|beacon|conduit|bell|crafter|chiseled_bookshelf|decorated_pot|sculk_sensor|sculk_catalyst|sculk_shrieker|calibrated_sculk_sensor|creaking_heart|trial_spawner|vault|spawner|shelf|copper_golem_statue)$/;
var DESTROY_ON_PUSH = /^(redstone_wire|redstone_torch|redstone_wall_torch|torch|wall_torch|soul_torch|soul_wall_torch|copper_torch|copper_wall_torch|repeater|comparator|lever|tripwire|tripwire_hook|cobweb|cake|candle_cake|dragon_egg|flower_pot|ladder|vine|snow|lily_pad|scaffolding|pumpkin|carved_pumpkin|jack_o_lantern|melon|cocoa|sugar_cane|cactus|bamboo|bamboo_sapling|chorus_plant|chorus_flower|sea_pickle|turtle_egg|sniffer_egg|frogspawn|pointed_dripstone|big_dripleaf|big_dripleaf_stem|small_dripleaf|spore_blossom|glow_lichen|sculk_vein|resin_clump|lantern|soul_lantern|end_rod|fire|soul_fire|water|lava|bubble_column|light|moss_carpet|pale_moss_carpet|pale_hanging_moss|hanging_roots|leaf_litter|wildflowers|bush|firefly_bush|short_dry_grass|tall_dry_grass|cactus_flower|pink_petals|azalea|flowering_azalea|heavy_core|decorated_pot|pitcher_crop|pitcher_plant|torchflower|torchflower_crop|sweet_berry_bush|nether_wart|wheat|carrots|potatoes|beetroots|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem|kelp|kelp_plant|seagrass|tall_seagrass|cave_vines|cave_vines_plant|weeping_vines|weeping_vines_plant|twisting_vines|twisting_vines_plant|structure_void)$/;
var DESTROY_SUFFIX = /(_button|_pressure_plate|_door|_bed|_banner|_wall_banner|_carpet|_sapling|_flower|_tulip|_orchid|_mushroom|_fungus|_roots|_sprouts|_coral|_coral_fan|_coral_wall_fan|_head|_wall_head|_skull|_wall_skull|_candle|candle|_shulker_box|shulker_box|_sign|_wall_sign|_hanging_sign|_wall_hanging_sign|_pane_dummy|_grass|_fern|_bush|_propagule|_lantern|_amethyst_bud|amethyst_cluster)$/;
var FLOWERS = /^(dandelion|poppy|blue_orchid|allium|azure_bluet|cornflower|lily_of_the_valley|wither_rose|oxeye_daisy|sunflower|lilac|rose_bush|peony|open_eyeblossom|closed_eyeblossom|fern|large_fern|dead_bush|short_grass|grass|tall_grass|crimson_roots|warped_roots|nether_sprouts|brown_mushroom|red_mushroom|crimson_fungus|warped_fungus|mangrove_propagule)$/;
function pushReactionOf(name) {
  if (/_glazed_terracotta$/.test(name)) return PUSH.PUSH_ONLY;
  if (IMMOVABLE.test(name)) return PUSH.BLOCK;
  if (DESTROY_ON_PUSH.test(name) || DESTROY_SUFFIX.test(name) || FLOWERS.test(name))
    return PUSH.DESTROY;
  return PUSH.NORMAL;
}
function hasBlockEntity(name) {
  return BLOCK_ENTITY.test(name);
}
function buttonTicks(name) {
  return name === "stone_button" || name === "polished_blackstone_button" ? 20 : 30;
}
function plateMaxWeight(name) {
  return name === "heavy_weighted_pressure_plate" ? 150 : 15;
}

// packages/redstone/src/containers.ts
var STACK_16 = /^(ender_pearl|snowball|egg|blue_egg|brown_egg|bucket|armor_stand|honey_bottle|written_book|.*_sign|.*_hanging_sign|.*_banner)$/;
var STACK_1 = /^(.*_(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots|horse_armor|boat|chest_boat|bed|shulker_box|bundle)|.*_bucket|potion|splash_potion|lingering_potion|bow|crossbow|trident|mace|shield|elytra|totem_of_undying|saddle|minecart|.*_minecart|music_disc_.*|enchanted_book|cake|carrot_on_a_stick|warped_fungus_on_a_stick|fishing_rod|flint_and_steel|shears|brush|spyglass|goat_horn|knowledge_book|debug_stick|writable_book|suspicious_stew|mushroom_stew|rabbit_stew|beetroot_soup|wolf_armor|shulker_box)$/;
function maxStackSize(itemId) {
  const id = itemId.replace(/^minecraft:/, "");
  if (STACK_1.test(id)) return 1;
  if (STACK_16.test(id)) return 16;
  return 64;
}
var SLOTS = [
  [/^(chest|trapped_chest|barrel|.*shulker_box)$/, 27],
  [/^hopper$/, 5],
  [/^(dispenser|dropper|crafter)$/, 9],
  [/^(furnace|blast_furnace|smoker)$/, 3],
  [/^brewing_stand$/, 5],
  [/^decorated_pot$/, 1]
];
function containerSlots(name) {
  for (const [re, n] of SLOTS) if (re.test(name)) return n;
  return 0;
}
function slotNumber(v) {
  const n = typeof v === "number" ? v : Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) ? n : null;
}
function itemsOf(data, size) {
  const out = Array.from({ length: size }, () => null);
  const items = data?.Items;
  if (!Array.isArray(items)) return out;
  let next = 0;
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const { Slot, id, count, Count, ...extra } = it;
    const raw = count ?? Count ?? 1;
    const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
    if (typeof id !== "string" || !id || !Number.isFinite(n) || n <= 0) continue;
    let slot = slotNumber(Slot);
    if (slot === null) slot = next;
    next = slot + 1;
    if (slot < 0 || slot >= size || out[slot]) continue;
    const stack = { id: id.includes(":") ? id : `minecraft:${id}`, count: n };
    if (Object.keys(extra).length) stack.extra = extra;
    out[slot] = stack;
  }
  return out;
}
function itemsToNbt(slots, original) {
  const first = Array.isArray(original) ? original[0] : void 0;
  const bigCount = first ? "Count" in first && !("count" in first) : false;
  const typedSlot = first ? typeof first.Slot === "string" : true;
  const out = [];
  slots.forEach((s, k) => {
    if (!s) return;
    const n = bigCount ? `${s.count}b` : s.count;
    out.push({
      Slot: typedSlot ? `${k}b` : k,
      id: s.id,
      ...bigCount ? { Count: n } : { count: n },
      ...s.extra ?? {}
    });
  });
  return out;
}
function sameItem(a, b) {
  return a.id === b.id && JSON.stringify(a.extra ?? {}) === JSON.stringify(b.extra ?? {});
}
function containerSignal(items, slots) {
  if (slots <= 0) return 0;
  let f = 0;
  for (const it of items) {
    if (!it) continue;
    const max = Math.min(64, maxStackSize(it.id));
    f = Math.fround(f + Math.fround(Math.min(it.count, max) / max));
  }
  f = Math.fround(f / slots);
  if (f <= 0) return 0;
  return Math.floor(Math.fround(f * 14)) + 1;
}
function stateSignal(name, props) {
  switch (name) {
    case "cake":
      return (7 - Number(props.bites ?? 0)) * 2;
    case "candle_cake":
      return 14;
    case "water_cauldron":
    case "powder_snow_cauldron":
      return Number(props.level ?? 0);
    case "lava_cauldron":
      return 3;
    case "cauldron":
      return props.level !== void 0 ? Number(props.level) : 0;
    case "composter":
      return Number(props.level ?? 0);
    case "end_portal_frame":
      return props.eye === "true" ? 15 : 0;
    case "respawn_anchor":
      return Math.floor(Number(props.charges ?? 0) / 4 * 15);
    case "beehive":
    case "bee_nest":
      return Number(props.honey_level ?? 0);
    case "jukebox":
      return props.has_record === "true" ? 1 : 0;
    case "lectern":
      return props.has_book === "true" ? 1 : 0;
    case "chiseled_bookshelf": {
      let n = 0;
      for (let i = 0; i < 6; i++) if (props[`slot_${i}_occupied`] === "true") n = i + 1;
      return n;
    }
  }
  if (name.endsWith("copper_bulb")) return props.lit === "true" ? 15 : 0;
  return null;
}
function hasAnalogOutput(name) {
  return containerSlots(name) > 0 || stateSignal(name, {}) !== null;
}

// packages/redstone/src/dirs.ts
var DOWN = 0;
var UP = 1;
var NORTH = 2;
var SOUTH = 3;
var WEST = 4;
var EAST = 5;
var DIR_NAMES = ["down", "up", "north", "south", "west", "east"];
var OPPOSITE2 = [UP, DOWN, SOUTH, NORTH, EAST, WEST];
var ALL = [DOWN, UP, NORTH, SOUTH, WEST, EAST];
var UPDATE_ORDER = [WEST, EAST, DOWN, UP, NORTH, SOUTH];
var SHAPE_ORDER = [WEST, EAST, NORTH, SOUTH, DOWN, UP];
var HORIZONTAL = [NORTH, EAST, SOUTH, WEST];
function dirOf(name) {
  switch (name) {
    case "down":
      return DOWN;
    case "up":
      return UP;
    case "north":
      return NORTH;
    case "south":
      return SOUTH;
    case "west":
      return WEST;
    case "east":
      return EAST;
    default:
      return -1;
  }
}
function axisOf(d) {
  return d < 2 ? 1 : d < 4 ? 2 : 0;
}
function clockwise(d) {
  switch (d) {
    case NORTH:
      return EAST;
    case EAST:
      return SOUTH;
    case SOUTH:
      return WEST;
    case WEST:
      return NORTH;
    default:
      return d;
  }
}
function counterClockwise(d) {
  switch (d) {
    case NORTH:
      return WEST;
    case WEST:
      return SOUTH;
    case SOUTH:
      return EAST;
    case EAST:
      return NORTH;
    default:
      return d;
  }
}

// packages/redstone/src/shapes.ts
var ALL_FACES = 63;
var bit = (d) => 1 << d;
var NONE = { top: 0, faces: 0, solid: false };
var FULL2 = { top: 1, faces: ALL_FACES, solid: true };
var NO_COLLISION = /^(air|cave_air|void_air|water|lava|bubble_column|fire|soul_fire|redstone_wire|torch|wall_torch|soul_torch|soul_wall_torch|copper_torch|copper_wall_torch|redstone_torch|redstone_wall_torch|lever|rail|powered_rail|detector_rail|activator_rail|tripwire|tripwire_hook|light|structure_void|nether_portal|end_portal|end_gateway|cobweb|sugar_cane|kelp|kelp_plant|seagrass|tall_seagrass|vine|glow_lichen|sculk_vein|resin_clump|short_grass|grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|short_dry_grass|tall_dry_grass|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|sunflower|lilac|rose_bush|peony|pitcher_plant|open_eyeblossom|closed_eyeblossom|pink_petals|wildflowers|leaf_litter|cactus_flower|brown_mushroom|red_mushroom|crimson_fungus|warped_fungus|crimson_roots|warped_roots|nether_sprouts|hanging_roots|spore_blossom|small_dripleaf|big_dripleaf_stem|cave_vines|cave_vines_plant|weeping_vines|weeping_vines_plant|twisting_vines|twisting_vines_plant|sweet_berry_bush|wheat|carrots|potatoes|beetroots|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem|nether_wart|torchflower_crop|pitcher_crop|frogspawn|pale_hanging_moss|mangrove_propagule|bamboo_sapling|moving_piston)$|(_button|_pressure_plate|_sign|_wall_sign|_hanging_sign|_wall_hanging_sign|_banner|_wall_banner|_sapling|_tulip|_coral|_coral_fan|_coral_wall_fan)$/;
var FORCE_SOLID = /(_pressure_plate|_sign|_banner)$|^moving_piston$/;
function wide(top, faces = bit(DOWN)) {
  return { top, faces, solid: top >= 0.1875 };
}
function narrow(top) {
  return { top, faces: 0, solid: top >= 1 };
}
function doorFace(props) {
  const f = dirOf(props.facing);
  if (f < 0) return 0;
  if (props.open !== "true") return bit(OPPOSITE2[f]);
  return bit(props.hinge === "right" ? clockwise(f) : counterClockwise(f));
}
function shapeOf(name, props, fullCube) {
  if (name === "snow") {
    const layers2 = Number(props.layers ?? 1);
    return layers2 <= 1 ? NONE : wide((layers2 - 1) * 2 / 16);
  }
  if (FORCE_SOLID.test(name)) return { top: 0, faces: 0, solid: true };
  if (NO_COLLISION.test(name)) return NONE;
  if (name.endsWith("_slab")) {
    if (props.type === "double") return FULL2;
    return props.type === "top" ? wide(1, bit(UP)) : wide(0.5);
  }
  if (name.endsWith("_stairs")) {
    const f = dirOf(props.facing);
    const back = f >= 0 ? bit(f) : 0;
    return wide(1, (props.half === "top" ? bit(UP) : bit(DOWN)) | back);
  }
  if (name.endsWith("_trapdoor")) {
    if (props.open === "true") {
      const f = dirOf(props.facing);
      return { top: 1, faces: f >= 0 ? bit(OPPOSITE2[f]) : 0, solid: true };
    }
    return props.half === "top" ? wide(1, bit(UP)) : wide(3 / 16);
  }
  if (name.endsWith("_door")) return { top: 1, faces: doorFace(props), solid: true };
  if (name.endsWith("_fence_gate")) return props.open === "true" ? NONE : narrow(1.5);
  if (/_fence$|_wall$/.test(name)) return narrow(1.5);
  if (/_carpet$/.test(name)) return wide(1 / 16);
  if (name === "piston" || name === "sticky_piston") {
    if (props.extended !== "true") return FULL2;
    const f = dirOf(props.facing);
    return { top: f === UP ? 0.75 : 1, faces: ALL_FACES & ~bit(f), solid: true };
  }
  if (name === "piston_head") {
    const f = dirOf(props.facing);
    return { top: 1, faces: f >= 0 ? bit(f) : 0, solid: true };
  }
  if (name === "ladder") {
    const f = dirOf(props.facing);
    return { top: 1, faces: f >= 0 ? bit(OPPOSITE2[f]) : 0, solid: true };
  }
  if (fullCube) return FULL2;
  switch (name) {
    case "repeater":
    case "comparator":
      return wide(2 / 16);
    case "daylight_detector":
      return wide(6 / 16);
    case "soul_sand":
    case "mud":
      return wide(14 / 16);
    case "farmland":
    case "dirt_path":
    case "grass_path":
      return wide(15 / 16);
    case "honey_block":
    case "cactus":
      return { top: 15 / 16, faces: 0, solid: true };
    case "chest":
    case "trapped_chest":
    case "ender_chest":
      return { top: 14 / 16, faces: 0, solid: true };
    case "lectern":
      return wide(15 / 16);
    case "enchanting_table":
      return wide(12 / 16);
    case "end_portal_frame":
      return wide(13 / 16);
    case "stonecutter":
      return wide(9 / 16);
    case "campfire":
    case "soul_campfire":
      return wide(7 / 16);
    case "cake":
    case "candle_cake":
      return { top: 0.5, faces: 0, solid: true };
    case "lily_pad":
      return wide(1.5 / 16);
    case "flower_pot":
      return narrow(6 / 16);
    case "heavy_core":
      return narrow(0.5);
    case "conduit":
      return narrow(11 / 16);
    case "lantern":
    case "soul_lantern":
    case "copper_lantern":
      return narrow(props.hanging === "true" ? 10 / 16 : 9 / 16);
    case "sea_pickle":
    case "turtle_egg":
      return narrow(7 / 16);
    case "scaffolding":
      return { top: 1, faces: bit(UP), solid: true };
    case "pointed_dripstone":
      return narrow(props.thickness === "tip" && props.vertical_direction === "up" ? 11 / 16 : 1);
    case "end_rod":
    case "lightning_rod":
      return narrow(props.facing === "up" || props.facing === "down" ? 1 : 10 / 16);
    case "chain":
    case "iron_chain":
      return narrow(props.axis === "y" || props.axis === void 0 ? 1 : 9.5 / 16);
  }
  if (/^potted_/.test(name)) return narrow(6 / 16);
  if (/(^|_)candle$/.test(name)) return narrow(6 / 16);
  if (/_wall_(head|skull)$/.test(name)) return narrow(0.75);
  if (/_(head|skull)$/.test(name)) return narrow(0.5);
  if (/_bed$/.test(name)) return { top: 9 / 16, faces: 0, solid: true };
  if (/copper_lantern$/.test(name)) return narrow(9 / 16);
  if (/_amethyst_bud$|^amethyst_cluster$/.test(name)) return narrow(7 / 16);
  if (/_chain$/.test(name)) return narrow(props.axis === "y" ? 1 : 9.5 / 16);
  if (/_lightning_rod$/.test(name))
    return narrow(props.facing === "up" || props.facing === "down" ? 1 : 10 / 16);
  return { top: 1, faces: 0, solid: true };
}
var REPLACEABLE2 = /^(air|cave_air|void_air|water|lava|bubble_column|fire|soul_fire|light|structure_void|short_grass|grass|tall_grass|fern|large_fern|dead_bush|bush|short_dry_grass|tall_dry_grass|vine|glow_lichen|sculk_vein|resin_clump|seagrass|tall_seagrass|crimson_roots|warped_roots|nether_sprouts|hanging_roots|snow|leaf_litter)$/;
function isReplaceable(name) {
  return REPLACEABLE2.test(name);
}
var FL = { EMPTY: 0, WATER: 1, FLOWING_WATER: 2, LAVA: 3, FLOWING_LAVA: 4 };
var EMPTY_FLUID = { type: FL.EMPTY, amount: 0, falling: false };
var WATER_SOURCE = { type: FL.WATER, amount: 8, falling: false };
var ALWAYS_WATER = /^(kelp|kelp_plant|seagrass|tall_seagrass|bubble_column)$/;
function fluidOf(name, props) {
  if (name === "water" || name === "lava") {
    const level = Number(props.level ?? 0);
    const water = name === "water";
    if (level === 0) return water ? WATER_SOURCE : { type: FL.LAVA, amount: 8, falling: false };
    const type = water ? FL.FLOWING_WATER : FL.FLOWING_LAVA;
    return level >= 8 ? { type, amount: 8, falling: true } : { type, amount: 8 - level, falling: false };
  }
  if (props.waterlogged === "true" || ALWAYS_WATER.test(name)) return WATER_SOURCE;
  return EMPTY_FLUID;
}
function isWaterType(type) {
  return type === FL.WATER || type === FL.FLOWING_WATER;
}
function isLavaType(type) {
  return type === FL.LAVA || type === FL.FLOWING_LAVA;
}
function legacyLevel(f) {
  if (f.type === FL.WATER || f.type === FL.LAVA) return 0;
  return 8 - Math.min(f.amount, 8) + (f.falling ? 8 : 0);
}
var FALL = { NONE: 0, BLOCK: 1, CONCRETE_POWDER: 2, BRUSHABLE: 3 };
function fallingOf(name) {
  if (/^(sand|red_sand|gravel|anvil|chipped_anvil|damaged_anvil|dragon_egg)$/.test(name))
    return FALL.BLOCK;
  if (name.endsWith("_concrete_powder")) return FALL.CONCRETE_POWDER;
  if (name === "suspicious_sand" || name === "suspicious_gravel") return FALL.BRUSHABLE;
  return FALL.NONE;
}
var HOLDS_NO_FLUID = /(_door|_sign|_wall_sign|_hanging_sign|_wall_hanging_sign)$|^(ladder|sugar_cane|bubble_column|nether_portal|end_portal|end_gateway|structure_void|kelp|kelp_plant|seagrass|tall_seagrass)$/;

// packages/redstone/src/states.ts
var SIDE_NONE = 0;
var SIDE_SIDE = 1;
var SIDE_UP = 2;
var SIDE_NAMES = ["none", "side", "up"];
var sideOf = (v) => v === "up" ? SIDE_UP : v === "side" ? SIDE_SIDE : 0;
function blockNameOf2(state) {
  const noNs = state.includes(":") ? state.slice(state.indexOf(":") + 1) : state;
  const br = noNs.indexOf("[");
  return br === -1 ? noNs : noNs.slice(0, br);
}
function propsOf2(state) {
  const br = state.indexOf("[");
  const out = {};
  if (br === -1) return out;
  for (const pair of state.slice(br + 1, -1).split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}
function stringifyState2(name, props) {
  const keys = Object.keys(props).sort();
  const base = `minecraft:${name}`;
  return keys.length ? `${base}[${keys.map((k) => `${k}=${props[k]}`).join(",")}]` : base;
}
function shapeFields(name, props, full) {
  const { top, faces, solid } = shapeOf(name, props, full);
  return { collision: top, faces, solid };
}
var StateTable = class {
  constructor(isFullCube) {
    this.isFullCube = isFullCube;
  }
  isFullCube;
  infos = [];
  ids = /* @__PURE__ */ new Map();
  withCache = [];
  baseTraits = /* @__PURE__ */ new Map();
  nameIds = /* @__PURE__ */ new Map();
  get size() {
    return this.infos.length;
  }
  idOf(state) {
    const hit = this.ids.get(state);
    if (hit !== void 0) return hit;
    const name = blockNameOf2(state);
    return this.add(stringifyState2(name, propsOf2(state)), name, propsOf2(state));
  }
  idOfName(name, props = {}) {
    return this.idOf(stringifyState2(name, props));
  }
  add(state, name, props) {
    const canonical = this.ids.get(state);
    if (canonical !== void 0) return canonical;
    let base = this.baseTraits.get(name);
    if (!base) {
      base = blockTraits(name, this.isFullCube);
      this.baseTraits.set(name, base);
    }
    const traits = stateTraits(base, props);
    const id = this.infos.length;
    const p = props;
    const info = {
      ...traits,
      id,
      state,
      props: p,
      facing: dirOf(p.facing),
      face: p.face,
      power: p.power !== void 0 ? Number(p.power) : -1,
      powered: p.powered === "true",
      lit: p.lit === "true",
      extended: p.extended === "true",
      open: p.open === "true",
      triggered: p.triggered === "true",
      enabled: p.enabled !== "false",
      locked: p.locked === "true",
      delay: p.delay !== void 0 ? Number(p.delay) : 1,
      subtract: p.mode === "subtract",
      sides: [0, 0, sideOf(p.north), sideOf(p.south), sideOf(p.west), sideOf(p.east)],
      push: pushReactionOf(name),
      blockEntity: hasBlockEntity(name),
      nameId: this.nameIdOf(name),
      ...shapeFields(name, p, this.isFullCube(name)),
      replaceable: isReplaceable(name),
      fluid: fluidOf(name, p),
      waterloggable: "waterlogged" in p,
      holdsNoFluid: HOLDS_NO_FLUID.test(name),
      falls: fallingOf(name)
    };
    this.infos.push(info);
    this.withCache.push(/* @__PURE__ */ new Map());
    this.ids.set(state, id);
    return id;
  }
  nameIdOf(name) {
    let n = this.nameIds.get(name);
    if (n === void 0) {
      n = this.nameIds.size;
      this.nameIds.set(name, n);
    }
    return n;
  }
  info(id) {
    return this.infos[id];
  }
  kind(id) {
    return this.infos[id].kind;
  }
  /** Same block with one or more properties changed (unknown properties are ignored). */
  with(id, key, value) {
    const cache = this.withCache[id];
    const k = `${key}=${value}`;
    const hit = cache.get(k);
    if (hit !== void 0) return hit;
    const info = this.info(id);
    let out = id;
    if (key in info.props && info.props[key] !== value) {
      const props = { ...info.props, [key]: value };
      out = this.add(stringifyState2(info.name, props), info.name, props);
    }
    cache.set(k, out);
    return out;
  }
  withBool(id, key, value) {
    return this.with(id, key, value ? "true" : "false");
  }
  withPower(id, power) {
    return this.with(id, "power", String(power));
  }
  withSides(id, n, e, s, w) {
    let out = this.with(id, "north", SIDE_NAMES[n]);
    out = this.with(out, "east", SIDE_NAMES[e]);
    out = this.with(out, "south", SIDE_NAMES[s]);
    return this.with(out, "west", SIDE_NAMES[w]);
  }
  withSide(id, dir, side) {
    const key = dir === NORTH ? "north" : dir === SOUTH ? "south" : dir === WEST ? "west" : "east";
    return this.with(id, key, SIDE_NAMES[side]);
  }
};

// packages/redstone/src/version.ts
function parts(v) {
  return v.split(".").map((n) => Number.parseInt(n, 10) || 0);
}
function versionAtLeast(a, b) {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}
function rulesFor(version) {
  const at = (v) => versionAtLeast(version, v);
  return {
    version,
    incrementalDust: !at("1.13"),
    liveDustSides: !at("1.16"),
    tickThisTickCheck: at("1.13"),
    queuedUpdates: at("1.19"),
    noteBlockState: at("1.13"),
    noteBlockImmovable: !at("1.13"),
    shapeSurvival: at("1.13"),
    splitBlocks: !at("1.13"),
    dustOnGlass: at("1.14"),
    maxScheduledPerTick: at("1.9.1") ? 65536 : 1e3,
    fallThroughReplaceable: at("1.13"),
    fallRemovesAtOnce: at("1.17")
  };
}

// packages/redstone/src/world.ts
var F = {
  NEIGHBORS: 1,
  CLIENTS: 2,
  INVISIBLE: 4,
  KNOWN_SHAPE: 16,
  SUPPRESS_DROPS: 32,
  MOVED: 64
};
var UPDATE_ALL = 3;
var P_EXTREMELY_HIGH = -3;
var P_VERY_HIGH = -2;
var P_HIGH = -1;
var P_NORMAL = 0;
var TickQueue = class {
  heap = [];
  scheduled = /* @__PURE__ */ new Map();
  running = /* @__PURE__ */ new Set();
  push(key, t) {
    this.scheduled.set(key, t);
    const h = this.heap;
    h.push(t);
    let k = h.length - 1;
    while (k > 0) {
      const parent = k - 1 >> 1;
      if (!heapLess(t, h[parent])) break;
      h[k] = h[parent];
      k = parent;
    }
    h[k] = t;
  }
  pop() {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (!top || !last || h.length === 0) return top;
    let k = 0;
    const n = h.length;
    for (; ; ) {
      const l = 2 * k + 1;
      if (l >= n) break;
      const r = l + 1;
      const c = r < n && heapLess(h[r], h[l]) ? r : l;
      if (!heapLess(h[c], last)) break;
      h[k] = h[c];
      k = c;
    }
    h[k] = last;
    return top;
  }
  load(heap, key) {
    this.heap = heap.map((t) => ({ ...t }));
    this.scheduled.clear();
    for (const t of this.heap) this.scheduled.set(key(t), t);
  }
};
var PAD = 2;
var GLASSY = /(^|_)glass$|^ice$|^sea_lantern$/;
var MAX_DEPTH = 900;
var MAX_UPDATES_PER_TICK = 2e7;
var MODERN_DEFAULTS = {
  piston_head: { facing: "north", short: "false", type: "normal" },
  moving_piston: { facing: "north", type: "normal" }
};
function heapLess(a, b) {
  return a.time !== b.time ? a.time < b.time : a.priority !== b.priority ? a.priority < b.priority : a.seq < b.seq;
}
var World = class {
  rules;
  states;
  size;
  offset;
  /** Array dimensions and where local (0,0,0) sits in them. */
  W;
  H;
  D;
  mx;
  my;
  mz;
  off;
  cells;
  /** Game time: ticks completed. */
  time = 0;
  events = [];
  AIR;
  defaults;
  wireSignals = true;
  handlingTick = false;
  seq = 0;
  blockTicks = new TickQueue();
  fluidTicks = new TickQueue();
  eventQueue = [];
  eventHead = 0;
  eventKeys = /* @__PURE__ */ new Set();
  moving = /* @__PURE__ */ new Map();
  tickers = [];
  pendingTickers = [];
  comparatorOut = /* @__PURE__ */ new Map();
  inventories = /* @__PURE__ */ new Map();
  plateEntities = /* @__PURE__ */ new Map();
  toggles = [];
  /** Falling block entities, in the order they were spawned (the game's entity order). */
  falling = [];
  nextEntityId = 1;
  /** Hopper block entities, ticked in the order they appeared. */
  hoppers = /* @__PURE__ */ new Map();
  /** A hopper may move an item next tick (something changed since they last all failed). */
  hopperWake = false;
  /** Players looking into a chest (trapped chests give that many as a signal). */
  openers = /* @__PURE__ */ new Map();
  changedMark;
  changed = [];
  depth = 0;
  updates = 0;
  // queued updates (1.19+)
  stack = [];
  added = [];
  count = 0;
  constructor(opts) {
    this.rules = rulesFor(opts.version);
    this.states = new StateTable(opts.isFullCube);
    this.defaults = { ...MODERN_DEFAULTS, ...opts.defaults };
    this.size = [...opts.size];
    this.offset = opts.offset ?? [0, 64, 0];
    const margin = Math.max(0, opts.margin ?? 6);
    const [sx, sy, sz] = opts.size;
    this.mx = PAD + margin;
    this.mz = PAD + margin;
    this.my = PAD + 1;
    this.W = sx + 2 * this.mx;
    this.D = sz + 2 * this.mz;
    this.H = sy + this.my + margin + PAD;
    const total = this.W * this.H * this.D;
    this.cells = new Uint16Array(total);
    this.changedMark = new Uint8Array(total);
    this.off = [-this.W * this.D, this.W * this.D, -this.W, this.W, -1, 1];
    this.AIR = this.states.idOf("minecraft:air");
    const ids = opts.palette.map((s) => this.states.idOf(s));
    let i = 0;
    for (let y = 0; y < sy; y++)
      for (let z3 = 0; z3 < sz; z3++)
        for (let x = 0; x < sx; x++, i++) {
          const id = ids[opts.data[i]];
          if (id !== void 0 && id !== this.AIR) this.cells[this.index(x, y, z3)] = id;
        }
    if (opts.ground ?? true) {
      const stone = this.states.idOf("minecraft:stone");
      for (let z3 = -margin; z3 < sz + margin; z3++)
        for (let x = -margin; x < sx + margin; x++) this.cells[this.index(x, -1, z3)] = stone;
    }
    if (this.AIR !== 0) throw new Error("air must be state 0");
    for (const be of opts.blockEntities ?? []) {
      const p = this.index(...be.pos);
      const slots = containerSlots(this.info(p).name);
      if (slots > 0) {
        const items = itemsOf(be.data, slots);
        if (items.some((s) => s)) this.inventories.set(p, items);
      }
      const out = be.data.OutputSignal;
      if (typeof out === "number") this.comparatorOut.set(p, out);
    }
    for (let k = 0; k < this.cells.length; k++)
      if (this.states.kind(this.cells[k]) === K.HOPPER)
        this.hoppers.set(k, { cooldown: -1, tickedGameTime: 0 });
    this.hopperWake = this.hoppers.size > 0;
  }
  // ---------------------------------------------------------------- coordinates
  /** Cell index of local build coordinates (no bounds check). */
  index(x, y, z3) {
    return x + this.mx + this.W * (z3 + this.mz + this.D * (y + this.my));
  }
  /** Local build coordinates of a cell. */
  coords(i) {
    const x = i % this.W;
    const t = (i - x) / this.W;
    const z3 = t % this.D;
    const y = (t - z3) / this.D;
    return [x - this.mx, y - this.my, z3 - this.mz];
  }
  /** Inside the simulated area (the build, its margin and the ground layer). */
  valid(i) {
    if (i < 0 || i >= this.cells.length) return false;
    const x = i % this.W;
    const t = (i - x) / this.W;
    const z3 = t % this.D;
    const y = (t - z3) / this.D;
    return x >= PAD && x < this.W - PAD && z3 >= PAD && z3 < this.D - PAD && y >= PAD && y < this.H - PAD;
  }
  inBuild(x, y, z3) {
    return x >= 0 && y >= 0 && z3 >= 0 && x < this.size[0] && y < this.size[1] && z3 < this.size[2];
  }
  rel(i, d, n = 1) {
    return i + this.off[d] * n;
  }
  info(i) {
    return this.states.infos[this.cells[i]];
  }
  stateAt(x, y, z3) {
    return this.info(this.index(x, y, z3)).state;
  }
  /** What the viewer should draw: a moving block shows the block it carries, where it lands. */
  displayState(i) {
    const m = this.moving.get(i);
    return m ? this.states.info(m.state).state : this.info(i).state;
  }
  /** Java's BlockPos.hashCode at this cell's world position (for HashSet/HashMap order). */
  hashOf(i) {
    const [x, y, z3] = this.coords(i);
    const wx = x + this.offset[0];
    const wy = y + this.offset[1];
    const wz = z3 + this.offset[2];
    return Math.imul(wy + Math.imul(wz, 31) | 0, 31) + wx | 0;
  }
  /** Iteration order of a Java HashSet/HashMap (capacity 16) holding these cells. */
  javaHashOrder(cells, hashes) {
    const bucket = hashes.map((h) => (h ^ h >>> 16) & 15);
    const idx = cells.map((_, k) => k);
    idx.sort((a, b) => bucket[a] - bucket[b] || a - b);
    return idx.map((k) => cells[k]);
  }
  // ---------------------------------------------------------------- change tracking
  markChanged(i) {
    if (this.changedMark[i]) return;
    this.changedMark[i] = 1;
    this.changed.push(i);
  }
  /** Cells whose state (or displayed state) changed since the last call. */
  takeChanges() {
    const out = this.changed;
    this.changed = [];
    for (const i of out) this.changedMark[i] = 0;
    return out;
  }
  event(type, i, detail) {
    this.events.push({ tick: this.time, type, pos: this.coords(i), ...detail ? { detail } : {} });
    if (this.events.length > 5e3) this.events.splice(0, 1e3);
  }
  // ---------------------------------------------------------------- Level.setBlock
  setBlock(i, id, flags, rec = 512) {
    if (!this.valid(i)) {
      if (id !== this.AIR) this.event("left-area", i, this.states.info(id).name);
      return false;
    }
    const oldId = this.cells[i];
    if (oldId === id) return false;
    this.cells[i] = id;
    this.markChanged(i);
    const oldI = this.states.info(oldId);
    const newI = this.states.info(id);
    const moved = (flags & F.MOVED) !== 0;
    this.onRemove(i, oldI, newI, moved);
    if (this.info(i).nameId !== newI.nameId) return false;
    this.onPlace(i, newI, oldI, moved);
    if (this.cells[i] !== id) return true;
    if (flags & F.NEIGHBORS) {
      this.updateNeighborsAt(i, oldI.nameId);
      if (hasAnalogOutput(newI.name)) this.updateNeighbourForOutputSignal(i, newI.nameId);
    }
    if (!(flags & F.KNOWN_SHAPE) && rec > 0) {
      const f = flags & ~(F.NEIGHBORS | F.SUPPRESS_DROPS);
      this.updateIndirectNeighbourShapes(oldI, i, f, rec - 1);
      this.updateNeighbourShapes(newI, i, f, rec - 1);
      this.updateIndirectNeighbourShapes(newI, i, f, rec - 1);
    }
    return true;
  }
  /** Level.removeBlock: the fluid left behind (always air here). */
  removeBlock(i) {
    return this.setBlock(i, this.AIR, UPDATE_ALL);
  }
  /** Level.destroyBlock: the block drops as an item. */
  destroyBlock(i, rec = 512) {
    const info = this.info(i);
    if (info.kind === K.AIR) return false;
    this.event("break", i, info.name);
    return this.setBlock(i, this.AIR, UPDATE_ALL, rec);
  }
  updateOrDestroy(oldId, newId, i, flags, rec) {
    if (newId === oldId) return;
    if (this.states.kind(newId) === K.AIR) this.destroyBlock(i, rec);
    else this.setBlock(i, newId, flags & ~F.SUPPRESS_DROPS, rec);
  }
  // ---------------------------------------------------------------- neighbour updates
  guard() {
    if (++this.updates > MAX_UPDATES_PER_TICK) {
      throw new Error("More than 20 million block updates in one tick: the circuit loops.");
    }
    return true;
  }
  /** Level.neighborChanged. */
  neighborChanged(i, src, from) {
    if (this.rules.queuedUpdates) {
      this.addAndRun(this.job(0, i, src, from));
      return;
    }
    if (this.depth > MAX_DEPTH) {
      this.event("suppressed", i);
      return;
    }
    this.depth++;
    try {
      this.runNeighborChanged(i, src, from);
    } finally {
      this.depth--;
    }
  }
  /** Level.updateNeighborsAt: the six neighbours in the game's order. */
  updateNeighborsAt(i, src, skip = -1) {
    if (this.rules.queuedUpdates) {
      this.addAndRun(this.job(1, i, src, i, skip));
      return;
    }
    for (const d of UPDATE_ORDER) if (d !== skip) this.neighborChanged(this.rel(i, d), src, i);
  }
  neighborShapeChanged(dir, neighborState, i, from, flags, rec) {
    if (this.rules.queuedUpdates) {
      const j = this.job(2, i, 0, from);
      j.dir = dir;
      j.state = neighborState;
      j.flags = flags;
      j.rec = rec;
      this.addAndRun(j);
      return;
    }
    this.runShapeUpdate(dir, neighborState, i, from, flags, rec);
  }
  job(kind, pos, src, from, skip = -1) {
    return {
      kind,
      pos,
      src,
      from,
      idx: kind === 1 && UPDATE_ORDER[0] === skip ? 1 : 0,
      skip,
      dir: 0,
      state: 0,
      flags: 0,
      rec: 0
    };
  }
  /** CollectingNeighborUpdater.addAndRun. */
  addAndRun(job) {
    const nested = this.count > 0;
    this.count++;
    if (nested) this.added.push(job);
    else this.stack.push(job);
    if (nested) return;
    try {
      while (this.stack.length > 0 || this.added.length > 0) {
        for (let k = this.added.length - 1; k >= 0; k--) this.stack.push(this.added[k]);
        this.added.length = 0;
        const top = this.stack[this.stack.length - 1];
        while (this.added.length === 0) {
          if (!this.runJobStep(top)) {
            this.stack.pop();
            break;
          }
        }
      }
    } finally {
      this.stack.length = 0;
      this.added.length = 0;
      this.count = 0;
    }
  }
  /** Run one step of a job; false when it has none left. */
  runJobStep(j) {
    if (j.kind === 0) {
      this.runNeighborChanged(j.pos, j.src, j.from);
      return false;
    }
    if (j.kind === 2) {
      this.runShapeUpdate(j.dir, j.state, j.pos, j.from, j.flags, j.rec);
      return false;
    }
    const d = UPDATE_ORDER[j.idx++];
    this.runNeighborChanged(this.rel(j.pos, d), j.src, j.pos);
    if (j.idx < 6 && UPDATE_ORDER[j.idx] === j.skip) j.idx++;
    return j.idx < 6;
  }
  runShapeUpdate(dir, neighborState, i, from, flags, rec) {
    this.guard();
    const old = this.cells[i];
    const next = this.updateShape(i, old, dir, neighborState, from);
    this.updateOrDestroy(old, next, i, flags, rec);
  }
  /** BlockState.updateNeighbourShapes. */
  updateNeighbourShapes(info, i, flags, rec) {
    for (const d of SHAPE_ORDER)
      this.neighborShapeChanged(OPPOSITE2[d], info.id, this.rel(i, d), i, flags, rec);
  }
  /** Only dust has indirect shape updates: wires one block up or down its connections. */
  updateIndirectNeighbourShapes(info, i, flags, rec) {
    if (info.kind !== K.WIRE) return;
    for (const d of HORIZONTAL) {
      if (info.sides[d] === SIDE_NONE) continue;
      const n = this.rel(i, d);
      if (this.info(n).kind === K.WIRE) continue;
      const below = this.rel(n, DOWN);
      if (this.info(below).kind === K.WIRE) {
        const p = this.rel(below, OPPOSITE2[d]);
        this.neighborShapeChanged(OPPOSITE2[d], this.cells[p], below, p, flags, rec);
      }
      const above = this.rel(n, UP);
      if (this.info(above).kind === K.WIRE) {
        const p = this.rel(above, OPPOSITE2[d]);
        this.neighborShapeChanged(OPPOSITE2[d], this.cells[p], above, p, flags, rec);
      }
    }
  }
  /** Block.updateFromNeighbourShapes. */
  updateFromNeighbourShapes(id, i) {
    let s = id;
    for (const d of SHAPE_ORDER) {
      const n = this.rel(i, d);
      s = this.updateShape(i, s, d, this.cells[n], n);
    }
    return s;
  }
  /** Level.updateNeighbourForOutputSignal: comparators next to (or behind a block from) it. */
  updateNeighbourForOutputSignal(i, src) {
    for (const d of HORIZONTAL) {
      let n = this.rel(i, d);
      let ni = this.info(n);
      if (ni.kind === K.COMPARATOR) this.neighborChanged(n, src, i);
      else if (ni.conductor) {
        n = this.rel(n, d);
        ni = this.info(n);
        if (ni.kind === K.COMPARATOR) this.neighborChanged(n, src, i);
      }
    }
  }
  // ---------------------------------------------------------------- scheduled ticks
  tickKey(i, type) {
    return i * 4096 + type;
  }
  /** Level.scheduleTick; `type` is the block asking (default: the block there now). */
  scheduleTick(i, delay, priority = P_NORMAL, type = this.info(i).nameId) {
    const key = this.tickKey(i, type);
    if (this.blockTicks.scheduled.has(key)) return;
    this.blockTicks.push(key, { time: this.time + delay, priority, seq: this.seq++, pos: i, type });
  }
  /** Level.scheduleTick for a fluid (type is the fluid: FL.WATER, FL.FLOWING_WATER…). */
  scheduleFluidTick(i, type, delay) {
    const key = this.tickKey(i, type);
    if (this.fluidTicks.scheduled.has(key)) return;
    this.fluidTicks.push(key, {
      time: this.time + delay,
      priority: P_NORMAL,
      seq: this.seq++,
      pos: i,
      type
    });
  }
  hasScheduledTick(i) {
    return this.blockTicks.scheduled.has(this.tickKey(i, this.info(i).nameId));
  }
  willTickThisTick(i) {
    return this.blockTicks.running.has(this.tickKey(i, this.info(i).nameId));
  }
  /** LevelTicks.tick: everything due now, at most maxScheduledPerTick, in order. */
  runTicks(q, run) {
    this.handlingTick = true;
    try {
      const due = [];
      while (q.heap.length > 0 && q.heap[0].time <= this.time) {
        if (due.length >= this.rules.maxScheduledPerTick) break;
        const t = q.pop();
        const key = this.tickKey(t.pos, t.type);
        q.scheduled.delete(key);
        q.running.add(key);
        due.push(t);
      }
      for (const t of due) {
        q.running.delete(this.tickKey(t.pos, t.type));
        run(t);
      }
    } finally {
      this.handlingTick = false;
      q.running.clear();
    }
  }
  runScheduledTicks() {
    this.runTicks(this.blockTicks, (t) => {
      if (this.info(t.pos).nameId === t.type) this.tickBlock(t.pos);
    });
  }
  /** ServerLevel.tickFluid: the fluid there must still be of the type that asked. */
  runFluidTicks() {
    this.runTicks(this.fluidTicks, (t) => {
      if (this.info(t.pos).fluid.type === t.type) this.tickFluid(t.pos);
    });
  }
  // ---------------------------------------------------------------- block events
  blockEvent(i, b0, b1) {
    const type = this.info(i).nameId;
    const key = `${i},${type},${b0},${b1}`;
    if (this.eventKeys.has(key)) return;
    this.eventKeys.add(key);
    this.eventQueue.push({ pos: i, type, b0, b1 });
  }
  runBlockEvents() {
    while (this.eventHead < this.eventQueue.length) {
      const e = this.eventQueue[this.eventHead++];
      this.eventKeys.delete(`${e.pos},${e.type},${e.b0},${e.b1}`);
      if (this.info(e.pos).nameId === e.type) this.triggerEvent(e.pos, e.b0, e.b1);
    }
    this.eventQueue = [];
    this.eventHead = 0;
  }
  // ---------------------------------------------------------------- the game tick
  /**
   * One game tick, in ServerLevel.tick's order: block ticks, fluid ticks, block events, entities
   * (pressure plates, falling blocks), block entities (hoppers, moving pistons).
   */
  tick() {
    this.time++;
    this.updates = 0;
    this.runScheduledTicks();
    this.runFluidTicks();
    this.runBlockEvents();
    this.tickEntities();
    this.tickBlockEntities();
  }
  run(ticks) {
    for (let t = 0; t < ticks; t++) this.tick();
  }
  /** Nothing scheduled, queued, falling or moving: the circuit rests until something changes. */
  get idle() {
    if (this.blockTicks.heap.length > 0 || this.fluidTicks.heap.length > 0) return false;
    if (this.eventQueue.length > this.eventHead || this.falling.length > 0) return false;
    if (this.tickers.some((m) => !m.removed) || this.pendingTickers.some((m) => !m.removed))
      return false;
    for (const n of this.plateEntities.values()) if (n > 0) return false;
    if (this.hopperWake) return false;
    for (const h of this.hoppers.values()) if (h.cooldown > 0) return false;
    return true;
  }
  /** Ticks until the next scheduled tick (Infinity if none). */
  get nextTickIn() {
    const t = this.blockTicks.heap[0];
    const f = this.fluidTicks.heap[0];
    const next = Math.min(t?.time ?? Infinity, f?.time ?? Infinity);
    return Number.isFinite(next) ? Math.max(0, next - this.time) : Infinity;
  }
  tickEntities() {
    for (const [i, n] of this.plateEntities) {
      if (n <= 0) continue;
      const info = this.info(i);
      if (info.kind !== K.PLATE && info.kind !== K.WEIGHTED_PLATE) continue;
      if (this.plateSignal(info) === 0) this.checkPlate(i, info, 0);
    }
    if (this.falling.length) {
      const ticked = [...this.falling];
      const gone = /* @__PURE__ */ new Set();
      for (const e of ticked) if (!this.tickFalling(e)) gone.add(e);
      if (gone.size) this.falling = this.falling.filter((e) => !gone.has(e));
    }
  }
  tickBlockEntities() {
    if (this.hoppers.size) this.hopperWake = this.tickHoppers();
    if (this.pendingTickers.length) {
      this.tickers.push(...this.pendingTickers);
      this.pendingTickers = [];
    }
    const list2 = this.tickers;
    for (let k = 0; k < list2.length; k++) {
      const m = list2[k];
      if (m.removed) continue;
      if (this.info(m.pos).kind !== K.MOVING_PISTON) {
        m.removed = true;
        if (this.moving.get(m.pos) === m) this.moving.delete(m.pos);
        continue;
      }
      this.tickMoving(m);
    }
    this.tickers = list2.filter((m) => !m.removed);
  }
  // ---------------------------------------------------------------- signals
  /** BlockState.getSignal: what the block at i gives a neighbour that looks at it along d. */
  signal(i, info, d) {
    switch (info.kind) {
      case K.WIRE:
        return this.wireSignal(i, info, d);
      case K.TORCH:
        return info.lit && d !== UP ? 15 : 0;
      case K.WALL_TORCH:
        return info.lit && info.facing !== d ? 15 : 0;
      case K.REPEATER:
        return info.powered && info.facing === d ? 15 : 0;
      case K.COMPARATOR:
        return info.powered && info.facing === d ? this.comparatorOut.get(i) ?? 0 : 0;
      case K.LEVER:
      case K.BUTTON:
      case K.LIGHTNING_ROD:
      case K.LECTERN:
      case K.TRIPWIRE_HOOK:
        return info.powered ? 15 : 0;
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        return this.plateSignal(info);
      case K.REDSTONE_BLOCK:
        return 15;
      case K.OBSERVER:
        return info.powered && info.facing === d ? 15 : 0;
      case K.TARGET:
      case K.DAYLIGHT:
      case K.SCULK_SENSOR:
        return Math.max(0, info.power);
      case K.RAIL:
        return info.name === "detector_rail" && info.powered ? 15 : 0;
      case K.TRAPPED_CHEST:
        return Math.min(15, this.openers.get(i) ?? 0);
      default:
        return 0;
    }
  }
  /** BlockState.getDirectSignal (strong power). */
  directSignal(i, info, d) {
    switch (info.kind) {
      case K.WIRE:
        return this.wireSignal(i, info, d);
      case K.TORCH:
      case K.WALL_TORCH:
        return d === DOWN ? this.signal(i, info, d) : 0;
      case K.REPEATER:
      case K.COMPARATOR:
      case K.OBSERVER:
        return this.signal(i, info, d);
      case K.LEVER:
      case K.BUTTON:
        return info.powered && connectedDir(info) === d ? 15 : 0;
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        return d === UP ? this.plateSignal(info) : 0;
      case K.LIGHTNING_ROD:
      case K.TRIPWIRE_HOOK:
        return info.powered && info.facing === d ? 15 : 0;
      case K.LECTERN:
        return d === UP && info.powered ? 15 : 0;
      case K.SCULK_SENSOR:
        return d === UP ? Math.max(0, info.power) : 0;
      case K.RAIL:
        return d === UP && info.name === "detector_rail" && info.powered ? 15 : 0;
      case K.TRAPPED_CHEST:
        return d === UP ? this.signal(i, info, d) : 0;
      default:
        return 0;
    }
  }
  /** Level.getSignal: a conductor passes on the strong power it receives. */
  levelSignal(i, d) {
    const info = this.info(i);
    const s = this.signal(i, info, d);
    return info.conductor ? Math.max(s, this.directSignalTo(i)) : s;
  }
  /** Level.getDirectSignalTo: strongest strong power into a block. */
  directSignalTo(i) {
    let best = 0;
    for (const d of ALL) {
      const n = this.rel(i, d);
      const s = this.directSignal(n, this.info(n), d);
      if (s > best) {
        best = s;
        if (best >= 15) return best;
      }
    }
    return best;
  }
  hasNeighborSignal(i) {
    for (const d of ALL) if (this.levelSignal(this.rel(i, d), d) > 0) return true;
    return false;
  }
  bestNeighborSignal(i) {
    let best = 0;
    for (const d of ALL) {
      const s = this.levelSignal(this.rel(i, d), d);
      if (s > best) {
        best = s;
        if (best >= 15) return best;
      }
    }
    return best;
  }
  /**
   * Power a block receives from its neighbours, without passing through other blocks: what a
   * redstone lamp or piston placed there would see. For probes.
   */
  receivedPower(i) {
    let best = this.directSignalTo(i);
    for (const d of ALL) {
      const n = this.rel(i, d);
      best = Math.max(best, this.signal(n, this.info(n), d));
    }
    return best;
  }
  isSignalSource(info) {
    return info.kind === K.WIRE ? this.wireSignals : info.signalSource;
  }
  // ---------------------------------------------------------------- redstone dust
  wireSignal(i, info, d) {
    if (!this.wireSignals || d === DOWN || info.power <= 0) return 0;
    if (d === UP) return info.power;
    if (this.rules.liveDustSides) return this.legacyWirePowers(i, d) ? info.power : 0;
    return info.sides[OPPOSITE2[d]] !== SIDE_NONE ? info.power : 0;
  }
  /** 1.8–1.15 BlockRedstoneWire.getWeakPower: sides worked out from the neighbours. */
  legacyWirePowers(i, d) {
    let set = 0;
    for (const e of HORIZONTAL) if (this.legacyPowerSourceAt(i, e)) set |= 1 << e;
    if (set === 0) return true;
    return (set & 1 << d) !== 0 && (set & 1 << counterClockwise(d)) === 0 && (set & 1 << clockwise(d)) === 0;
  }
  legacyPowerSourceAt(i, side) {
    const b = this.rel(i, side);
    const bi = this.info(b);
    const aboveConducts = this.info(this.rel(i, UP)).conductor;
    if (!aboveConducts && bi.conductor && this.info(this.rel(b, UP)).kind === K.WIRE) return true;
    if (this.wireConnectsTo(bi, side)) return true;
    if (bi.kind === K.REPEATER && bi.powered && bi.facing === side) return true;
    return !bi.conductor && this.info(this.rel(b, DOWN)).kind === K.WIRE;
  }
  /** RedStoneWireBlock.shouldConnectTo (dir -1 = null). */
  wireConnectsTo(info, dir) {
    if (info.kind === K.WIRE) return true;
    if (info.kind === K.REPEATER)
      return dir >= 0 && (info.facing === dir || info.facing === OPPOSITE2[dir]);
    if (info.kind === K.OBSERVER) return dir === info.facing;
    return dir >= 0 && this.isSignalSource(info);
  }
  canHoldWire(info) {
    if (!this.rules.dustOnGlass && GLASSY.test(info.name)) return false;
    return info.sturdyTop || info.kind === K.HOPPER;
  }
  connectingSide(i, dir, canConnectUp) {
    const n = this.rel(i, dir);
    const ni = this.info(n);
    if (canConnectUp && this.canHoldWire(ni) && this.wireConnectsTo(this.info(this.rel(n, UP)), -1))
      return ni.sturdySide ? SIDE_UP : SIDE_SIDE;
    if (!this.wireConnectsTo(ni, dir) && (ni.conductor || !this.wireConnectsTo(this.info(this.rel(n, DOWN)), -1)))
      return SIDE_NONE;
    return SIDE_SIDE;
  }
  /** RedStoneWireBlock.getConnectionState (1.16+), or plain connections before 1.16. */
  wireConnectionState(i, id) {
    const st = this.states;
    const info = st.info(id);
    const canUp = !this.info(this.rel(i, UP)).conductor;
    let n = this.connectingSide(i, NORTH, canUp);
    let e = this.connectingSide(i, EAST, canUp);
    let s = this.connectingSide(i, SOUTH, canUp);
    let w = this.connectingSide(i, WEST, canUp);
    if (this.rules.liveDustSides) return st.withSides(id, n, e, s, w);
    const wasDot = isDot(info);
    if (wasDot && !n && !e && !s && !w) return st.withSides(id, 0, 0, 0, 0);
    const noNS = !n && !s;
    const noEW = !e && !w;
    if (!w && noNS) w = SIDE_SIDE;
    if (!e && noNS) e = SIDE_SIDE;
    if (!n && noEW) n = SIDE_SIDE;
    if (!s && noEW) s = SIDE_SIDE;
    return st.withSides(id, n, e, s, w);
  }
  wireUpdateShape(i, id, dir) {
    if (dir === DOWN) return id;
    if (dir === UP || this.rules.liveDustSides) return this.wireConnectionState(i, id);
    const info = this.states.info(id);
    const side = this.connectingSide(i, dir, !this.info(this.rel(i, UP)).conductor);
    if (side !== SIDE_NONE === (info.sides[dir] !== SIDE_NONE) && !isCross(info))
      return this.states.withSide(id, dir, side);
    const cross = this.states.withSides(id, SIDE_SIDE, SIDE_SIDE, SIDE_SIDE, SIDE_SIDE);
    return this.wireConnectionState(i, this.states.withSide(cross, dir, side));
  }
  wirePower(info) {
    return info.kind === K.WIRE ? info.power : 0;
  }
  wireTarget(i) {
    this.wireSignals = false;
    const received = this.bestNeighborSignal(i);
    this.wireSignals = true;
    let j = 0;
    if (received < 15) {
      const aboveConducts = this.info(this.rel(i, UP)).conductor;
      for (const d of HORIZONTAL) {
        const n = this.rel(i, d);
        const ni = this.info(n);
        j = Math.max(j, this.wirePower(ni));
        if (ni.conductor && !aboveConducts)
          j = Math.max(j, this.wirePower(this.info(this.rel(n, UP))));
        else if (!ni.conductor) j = Math.max(j, this.wirePower(this.info(this.rel(n, DOWN))));
      }
    }
    return Math.max(received, j - 1);
  }
  /** 1.8–1.12 calculateCurrentChanges: one level at a time while depowering. */
  legacyWireTarget(i, info) {
    let j = info.power;
    this.wireSignals = false;
    const k = this.bestNeighborSignal(i);
    this.wireSignals = true;
    if (k > 0 && k > j - 1) j = k;
    let l = 0;
    const aboveConducts = this.info(this.rel(i, UP)).conductor;
    for (const d of HORIZONTAL) {
      const n = this.rel(i, d);
      const ni = this.info(n);
      l = Math.max(l, this.wirePower(ni));
      if (ni.conductor && !aboveConducts)
        l = Math.max(l, this.wirePower(this.info(this.rel(n, UP))));
      else if (!ni.conductor) l = Math.max(l, this.wirePower(this.info(this.rel(n, DOWN))));
    }
    if (l > j) j = l - 1;
    else if (j > 0) j--;
    else j = 0;
    if (k > j - 1) j = k;
    return j;
  }
  /** RedStoneWireBlock.updatePowerStrength. */
  updateWirePower(i, id) {
    const info = this.states.info(id);
    const target = this.rules.incrementalDust ? this.legacyWireTarget(i, info) : this.wireTarget(i);
    if (info.power === target) return;
    if (this.cells[i] === id) this.setBlock(i, this.states.withPower(id, target), F.CLIENTS);
    const h = this.hashOf(i);
    const cells = [i];
    const hashes = [h];
    const dh = [-31, 31, -961, 961, -1, 1];
    for (const d of ALL) {
      cells.push(this.rel(i, d));
      hashes.push(h + dh[d] | 0);
    }
    const src = info.nameId;
    for (const p of this.javaHashOrder(cells, hashes)) this.updateNeighborsAt(p, src);
  }
  updateNeighborsOfNeighboringWires(i, src) {
    for (const d of HORIZONTAL) this.checkCornerChangeAt(this.rel(i, d), src);
    for (const d of HORIZONTAL) {
      const n = this.rel(i, d);
      this.checkCornerChangeAt(this.rel(n, this.info(n).conductor ? UP : DOWN), src);
    }
  }
  checkCornerChangeAt(i, src) {
    if (this.info(i).kind !== K.WIRE) return;
    this.updateNeighborsAt(i, src);
    for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), src);
  }
  // ---------------------------------------------------------------- survival
  canSurvive(i, info) {
    switch (info.kind) {
      case K.WIRE:
        return this.canHoldWire(this.info(this.rel(i, DOWN)));
      case K.REPEATER:
      case K.COMPARATOR:
      case K.RAIL:
      case K.POWERED_RAIL:
        return this.info(this.rel(i, DOWN)).sturdyTop;
      case K.TORCH:
        return this.info(this.rel(i, DOWN)).centerTop;
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        return this.info(this.rel(i, DOWN)).centerTop;
      case K.WALL_TORCH:
        return this.info(this.rel(i, OPPOSITE2[info.facing])).sturdySide;
      case K.LEVER:
      case K.BUTTON: {
        const c = connectedDir(info);
        const support = this.info(this.rel(i, OPPOSITE2[c]));
        return c === UP ? support.sturdyTop : support.sturdySide;
      }
      case K.PISTON_HEAD: {
        const base = this.info(this.rel(i, OPPOSITE2[info.facing]));
        return this.isFittingBase(info, base) || base.kind === K.MOVING_PISTON && base.facing === info.facing;
      }
      case K.DOOR:
        return info.props.half === "upper" ? this.info(this.rel(i, DOWN)).kind === K.DOOR : this.info(this.rel(i, DOWN)).sturdyTop;
      case K.POINTED_DRIPSTONE: {
        const tip = dripstoneTip(info);
        const s = this.info(this.rel(i, OPPOSITE2[tip]));
        return (s.faces & 1 << tip) !== 0 || s.kind === K.POINTED_DRIPSTONE && dripstoneTip(s) === tip;
      }
      default:
        return true;
    }
  }
  isFittingBase(head, base) {
    const sticky = head.props.type === "sticky";
    return base.kind === K.PISTON && base.name === "sticky_piston" === sticky && base.facing === head.facing && base.extended;
  }
  // ---------------------------------------------------------------- shape updates
  /** BlockState.updateShape: dir points from this block to the neighbour that changed. */
  updateShape(i, id, dir, neighbor, _from) {
    const info = this.states.info(id);
    const surviveOnShape = this.rules.shapeSurvival;
    if (info.waterloggable && info.fluid.type === FL.WATER)
      this.scheduleFluidTick(i, FL.WATER, this.fluidTickDelay(FL.WATER));
    switch (info.kind) {
      case K.FALLING:
        if (!surviveOnShape) return id;
        if (info.falls === FALL.CONCRETE_POWDER && this.touchesWater(i))
          return this.concreteOf(info);
        this.scheduleTick(i, 2, P_NORMAL, info.nameId);
        return id;
      case K.POINTED_DRIPSTONE: {
        if (dir !== UP && dir !== DOWN) return id;
        const tip = dripstoneTip(info);
        if (tip === DOWN && this.hasScheduledTickOf(i, info.nameId)) return id;
        if (dir === OPPOSITE2[tip] && !this.canSurvive(i, info))
          this.scheduleTick(i, tip === DOWN ? 2 : 1, P_NORMAL, info.nameId);
        return id;
      }
      case K.LIQUID:
        if (this.isSource(info.fluid) || this.isSource(this.states.info(neighbor).fluid))
          this.scheduleFluidTick(i, info.fluid.type, this.fluidTickDelay(info.fluid.type));
        return id;
      case K.WIRE:
        return this.wireUpdateShape(i, id, dir);
      case K.REPEATER:
        if (dir >= NORTH && axisOf(dir) !== axisOf(info.facing))
          return this.states.withBool(id, "locked", this.isLocked(i, info));
        return id;
      case K.OBSERVER:
        if (info.facing === dir && !info.powered && !this.hasScheduledTickOf(i, info.nameId))
          this.scheduleTick(i, 2, P_NORMAL, info.nameId);
        return id;
      case K.TORCH:
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        return surviveOnShape && dir === DOWN && !this.canSurvive(i, info) ? this.AIR : id;
      case K.WALL_TORCH:
        return surviveOnShape && dir === OPPOSITE2[info.facing] && !this.canSurvive(i, info) ? this.AIR : id;
      case K.LEVER:
      case K.BUTTON:
        return surviveOnShape && OPPOSITE2[connectedDir(info)] === dir && !this.canSurvive(i, info) ? this.AIR : id;
      case K.PISTON_HEAD:
        return dir === OPPOSITE2[info.facing] && !this.canSurvive(i, info) ? this.AIR : id;
      case K.DOOR: {
        const lower = info.props.half === "lower";
        if (dir === UP || dir === DOWN) {
          if (lower === (dir === UP)) {
            const ni = this.states.info(neighbor);
            if (ni.nameId === info.nameId && ni.props.half !== info.props.half) {
              let s = this.states.with(id, "open", ni.props.open ?? "false");
              s = this.states.with(s, "powered", ni.props.powered ?? "false");
              s = this.states.with(s, "facing", ni.props.facing ?? "north");
              return this.states.with(s, "hinge", ni.props.hinge ?? "left");
            }
            return this.AIR;
          }
          if (lower && dir === DOWN && !this.canSurvive(i, info)) return this.AIR;
        }
        return id;
      }
      default:
        return id;
    }
  }
  // ---------------------------------------------------------------- onPlace / onRemove
  onPlace(i, info, old, moved) {
    const sameBlock = old.nameId === info.nameId;
    switch (info.kind) {
      case K.WIRE:
        if (!sameBlock) {
          this.updateWirePower(i, info.id);
          this.updateNeighborsAt(this.rel(i, UP), info.nameId);
          this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
          this.updateNeighborsOfNeighboringWires(i, info.nameId);
        }
        return;
      case K.TORCH:
      case K.WALL_TORCH:
        if (this.rules.splitBlocks && (!info.lit || sameBlock && old.lit)) return;
        for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), info.nameId);
        return;
      case K.REPEATER:
      case K.COMPARATOR:
        if (info.kind === K.COMPARATOR && !this.comparatorOut.has(i)) this.comparatorOut.set(i, 0);
        this.updateDiodeFront(i, info);
        return;
      case K.OBSERVER:
        if (!sameBlock && info.powered && !this.hasScheduledTick(i)) {
          const s = this.states.withBool(info.id, "powered", false);
          this.setBlock(i, s, F.CLIENTS | F.KNOWN_SHAPE);
          this.updateObserverFront(i, this.states.info(s));
        }
        return;
      case K.PISTON:
        if (!sameBlock && !this.moving.has(i)) this.checkIfExtend(i, info);
        return;
      case K.TNT:
        if (!sameBlock && this.hasNeighborSignal(i)) this.primeTnt(i);
        return;
      case K.HOPPER:
        if (!sameBlock) {
          this.hoppers.set(i, { cooldown: -1, tickedGameTime: 0 });
          this.hopperWake = true;
          this.checkHopper(i, info);
        }
        return;
      case K.COPPER_BULB:
        if (!sameBlock) this.checkBulb(i, info);
        return;
      case K.POWERED_RAIL:
        if (!sameBlock && !moved) this.neighborChanged(i, info.nameId, i);
        return;
      case K.FALLING:
        if (!this.rules.shapeSurvival) {
          if (sameBlock) return;
          if (info.falls === FALL.CONCRETE_POWDER && this.touchesWater(i)) {
            this.setBlock(i, this.concreteOf(info), UPDATE_ALL);
            return;
          }
        }
        this.scheduleTick(i, 2, P_NORMAL, info.nameId);
        return;
      case K.LIQUID:
        if (this.shouldSpreadLiquid(i, info))
          this.scheduleFluidTick(i, info.fluid.type, this.fluidTickDelay(info.fluid.type));
        return;
      default:
        return;
    }
  }
  onRemove(i, old, info, moved) {
    const sameBlock = old.nameId === info.nameId;
    if (!sameBlock && old.blockEntity) {
      if (this.inventories.delete(i)) this.hopperWake = true;
      this.hoppers.delete(i);
      this.openers.delete(i);
    }
    switch (old.kind) {
      case K.WIRE:
        if (!moved && !sameBlock) {
          for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), old.nameId);
          this.updateWirePower(i, old.id);
          this.updateNeighborsOfNeighboringWires(i, old.nameId);
        }
        return;
      case K.TORCH:
      case K.WALL_TORCH:
        if (moved) return;
        if (this.rules.splitBlocks && (!old.lit || sameBlock && info.lit)) return;
        for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), old.nameId);
        return;
      case K.REPEATER:
      case K.COMPARATOR:
        if (!moved && !sameBlock) {
          this.comparatorOut.delete(i);
          this.updateDiodeFront(i, old);
        } else if (this.rules.splitBlocks && old.powered && !info.powered) {
          for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), old.nameId);
        }
        return;
      case K.OBSERVER:
        if (!sameBlock && old.powered && this.hasScheduledTickOf(i, old.nameId))
          this.updateObserverFront(
            i,
            this.states.info(this.states.withBool(old.id, "powered", false))
          );
        return;
      case K.LEVER:
      case K.BUTTON:
        if (!moved && !sameBlock && old.powered) this.updateAttachedNeighbours(i, old);
        return;
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        if (!moved && !sameBlock && this.plateSignal(old) > 0) {
          this.updateNeighborsAt(i, old.nameId);
          this.updateNeighborsAt(this.rel(i, DOWN), old.nameId);
        }
        if (!sameBlock) this.plateEntities.delete(i);
        return;
      case K.PISTON_HEAD:
        if (!sameBlock) {
          const b = this.rel(i, OPPOSITE2[old.facing]);
          if (this.isFittingBase(old, this.info(b))) this.destroyBlock(b);
        }
        return;
      case K.MOVING_PISTON:
        if (!sameBlock) {
          const m = this.moving.get(i);
          if (m) this.finalTick(m);
        }
        return;
      case K.POWERED_RAIL:
        if (!moved && !sameBlock) {
          if (/^ascending/.test(old.props.shape ?? ""))
            this.updateNeighborsAt(this.rel(i, UP), old.nameId);
          this.updateNeighborsAt(i, old.nameId);
          this.updateNeighborsAt(this.rel(i, DOWN), old.nameId);
        }
        return;
      default:
        return;
    }
  }
  hasScheduledTickOf(i, nameId) {
    return this.blockTicks.scheduled.has(this.tickKey(i, nameId));
  }
  // ---------------------------------------------------------------- neighbour changed
  runNeighborChanged(i, src, from) {
    this.guard();
    const info = this.info(i);
    switch (info.kind) {
      case K.AIR:
      case K.SOLID:
        return;
      case K.FALLING:
        if (this.rules.shapeSurvival) return;
        if (info.falls === FALL.CONCRETE_POWDER && this.touchesWater(i)) {
          this.setBlock(i, this.concreteOf(info), UPDATE_ALL);
          return;
        }
        this.scheduleTick(i, 2);
        return;
      case K.LIQUID:
        if (this.shouldSpreadLiquid(i, info))
          this.scheduleFluidTick(i, info.fluid.type, this.fluidTickDelay(info.fluid.type));
        return;
      case K.WIRE:
        if (this.canSurvive(i, info)) this.updateWirePower(i, info.id);
        else this.destroyBlock(i);
        return;
      case K.TORCH:
      case K.WALL_TORCH:
        if (!this.rules.shapeSurvival && !this.canSurvive(i, info)) {
          this.destroyBlock(i);
          return;
        }
        if (info.lit === this.torchHasSignal(i, info) && !(this.rules.tickThisTickCheck && this.willTickThisTick(i)))
          this.scheduleTick(i, 2);
        return;
      case K.REPEATER:
      case K.COMPARATOR:
        if (!this.canSurvive(i, info)) {
          this.destroyBlock(i);
          for (const d of ALL) this.updateNeighborsAt(this.rel(i, d), info.nameId);
          return;
        }
        if (info.kind === K.REPEATER) this.repeaterCheck(i, info);
        else this.comparatorCheck(i, info);
        return;
      case K.LEVER:
      case K.BUTTON:
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        if (!this.rules.shapeSurvival && !this.canSurvive(i, info)) this.destroyBlock(i);
        return;
      case K.LAMP: {
        const powered = this.hasNeighborSignal(i);
        if (info.lit !== powered) {
          if (info.lit) this.scheduleTick(i, 4);
          else this.setBlock(i, this.states.withBool(info.id, "lit", true), F.CLIENTS);
        }
        return;
      }
      case K.PISTON:
        this.checkIfExtend(i, info);
        return;
      case K.PISTON_HEAD:
        if (this.canSurvive(i, info))
          this.neighborChanged(this.rel(i, OPPOSITE2[info.facing]), src, from);
        return;
      case K.NOTE_BLOCK: {
        const powered = this.hasNeighborSignal(i);
        if (powered !== info.powered) {
          if (powered && this.info(this.rel(i, UP)).kind === K.AIR) this.blockEvent(i, 0, 0);
          const s = this.states.withBool(info.id, "powered", powered);
          this.setBlock(i, s, this.rules.noteBlockState ? UPDATE_ALL : F.CLIENTS | F.KNOWN_SHAPE);
        }
        return;
      }
      case K.DOOR: {
        const other = this.rel(i, info.props.half === "lower" ? UP : DOWN);
        const powered = this.hasNeighborSignal(i) || this.hasNeighborSignal(other);
        if (src !== info.nameId && powered !== info.powered) {
          let s = this.states.withBool(info.id, "powered", powered);
          s = this.states.withBool(s, "open", powered);
          this.setBlock(i, s, F.CLIENTS);
        }
        return;
      }
      case K.TRAPDOOR: {
        const powered = this.hasNeighborSignal(i);
        if (powered !== info.powered) {
          let s = this.states.withBool(info.id, "powered", powered);
          if (info.open !== powered) s = this.states.withBool(s, "open", powered);
          this.setBlock(i, s, F.CLIENTS);
        }
        return;
      }
      case K.FENCE_GATE: {
        const powered = this.hasNeighborSignal(i);
        if (powered !== info.powered) {
          let s = this.states.withBool(info.id, "powered", powered);
          s = this.states.withBool(s, "open", powered);
          this.setBlock(i, s, F.CLIENTS);
        }
        return;
      }
      case K.DISPENSER:
      case K.CRAFTER: {
        const powered = this.hasNeighborSignal(i) || info.kind === K.DISPENSER && this.hasNeighborSignal(this.rel(i, UP));
        if (powered && !info.triggered) {
          this.scheduleTick(i, 4);
          this.setBlock(i, this.states.withBool(info.id, "triggered", true), F.INVISIBLE);
        } else if (!powered && info.triggered) {
          let s = this.states.withBool(info.id, "triggered", false);
          if (info.kind === K.CRAFTER) s = this.states.withBool(s, "crafting", false);
          this.setBlock(i, s, F.INVISIBLE);
        }
        return;
      }
      case K.HOPPER:
        this.checkHopper(i, info);
        return;
      case K.COPPER_BULB:
        this.checkBulb(i, info);
        return;
      case K.TNT:
        if (this.hasNeighborSignal(i)) this.primeTnt(i);
        return;
      case K.POWERED_RAIL:
        if (!this.canSurvive(i, info)) {
          this.destroyBlock(i);
          return;
        }
        this.updatePoweredRail(i, info);
        return;
      case K.RAIL:
        if (!this.canSurvive(i, info)) this.destroyBlock(i);
        return;
      case K.BELL: {
        const powered = this.hasNeighborSignal(i);
        if (powered !== info.powered) {
          if (powered) this.event("bell", i);
          this.setBlock(i, this.states.withBool(info.id, "powered", powered), UPDATE_ALL);
        }
        return;
      }
      default:
        return;
    }
  }
  // ---------------------------------------------------------------- scheduled tick handlers
  tickBlock(i) {
    const info = this.info(i);
    switch (info.kind) {
      case K.TORCH:
      case K.WALL_TORCH:
        this.tickTorch(i, info);
        return;
      case K.REPEATER:
        this.tickRepeater(i, info);
        return;
      case K.COMPARATOR:
        this.refreshComparator(i, info);
        return;
      case K.LAMP:
        if (info.lit && !this.hasNeighborSignal(i))
          this.setBlock(i, this.states.withBool(info.id, "lit", false), F.CLIENTS);
        return;
      case K.OBSERVER:
        if (info.powered)
          this.setBlock(i, this.states.withBool(info.id, "powered", false), F.CLIENTS);
        else {
          this.setBlock(i, this.states.withBool(info.id, "powered", true), F.CLIENTS);
          this.scheduleTick(i, 2);
        }
        this.updateObserverFront(i, info);
        return;
      case K.BUTTON:
        if (info.powered) {
          this.setBlock(i, this.states.withBool(info.id, "powered", false), UPDATE_ALL);
          this.updateAttachedNeighbours(i, info);
        }
        return;
      case K.PLATE:
      case K.WEIGHTED_PLATE: {
        const s = this.plateSignal(info);
        if (s > 0) this.checkPlate(i, info, s);
        return;
      }
      case K.TARGET:
        if (info.power > 0) this.setBlock(i, this.states.withPower(info.id, 0), UPDATE_ALL);
        return;
      case K.DISPENSER:
        this.dispenseFrom(i, info);
        return;
      case K.CRAFTER:
        this.event("craft", i);
        return;
      case K.FALLING:
        if (this.isFree(this.info(this.rel(i, DOWN))) && this.valid(this.rel(i, DOWN)))
          this.spawnFalling(i, info, info.falls === FALL.BRUSHABLE);
        return;
      case K.POINTED_DRIPSTONE:
        if (dripstoneTip(info) === UP) {
          if (!this.canSurvive(i, info)) this.destroyBlock(i);
        } else this.spawnFallingStalactite(i);
        return;
      case K.LIGHTNING_ROD:
        if (info.powered) {
          this.setBlock(i, this.states.withBool(info.id, "powered", false), UPDATE_ALL);
          this.updateNeighborsAt(this.rel(i, OPPOSITE2[info.facing]), info.nameId);
        }
        return;
      case K.LECTERN:
        if (info.powered) this.lecternPowered(i, info, false);
        return;
      case K.SCULK_SENSOR: {
        const phase = info.props.sculk_sensor_phase;
        if (phase === "active") {
          let s = this.states.with(info.id, "sculk_sensor_phase", "cooldown");
          s = this.states.withPower(s, 0);
          this.setBlock(i, s, UPDATE_ALL);
          this.scheduleTick(i, 10);
          this.updateNeighborsAt(i, info.nameId);
          this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
        } else if (phase === "cooldown") {
          this.setBlock(i, this.states.with(info.id, "sculk_sensor_phase", "inactive"), UPDATE_ALL);
        }
        return;
      }
      default:
        return;
    }
  }
  // ---------------------------------------------------------------- torches
  torchHasSignal(i, info) {
    if (info.kind === K.TORCH) return this.levelSignal(this.rel(i, DOWN), DOWN) > 0;
    const d = OPPOSITE2[info.facing];
    return this.levelSignal(this.rel(i, d), d) > 0;
  }
  /** RedstoneTorchBlock.isToggledTooFrequently: 8 toggles within 60 ticks burns it out. */
  toggledTooOften(i, add) {
    if (add) this.toggles.push({ pos: i, when: this.time });
    let n = 0;
    for (const t of this.toggles) if (t.pos === i && ++n >= 8) return true;
    return false;
  }
  tickTorch(i, info) {
    const powered = this.torchHasSignal(i, info);
    while (this.toggles.length > 0 && this.time - this.toggles[0].when > 60)
      this.toggles.shift();
    if (info.lit) {
      if (powered) {
        this.setBlock(i, this.states.withBool(info.id, "lit", false), UPDATE_ALL);
        if (this.toggledTooOften(i, true)) {
          this.event("burnout", i);
          this.scheduleTick(i, 160);
        }
      }
    } else if (!powered && !this.toggledTooOften(i, false)) {
      this.setBlock(i, this.states.withBool(info.id, "lit", true), UPDATE_ALL);
    }
  }
  // ---------------------------------------------------------------- repeaters and comparators
  isDiode(info) {
    return info.kind === K.REPEATER || info.kind === K.COMPARATOR;
  }
  /** DiodeBlock.getInputSignal (+ ComparatorBlock's container reading). */
  diodeInput(i, info) {
    const d = info.facing;
    const b = this.rel(i, d);
    let s = this.levelSignal(b, d);
    const bi = this.info(b);
    if (s < 15 && bi.kind === K.WIRE) s = Math.max(s, bi.power);
    if (info.kind !== K.COMPARATOR) return s;
    const analog = this.analogSignal(b, bi);
    if (analog !== null) return analog;
    if (s < 15 && bi.conductor) {
      const b2 = this.rel(b, d);
      const a2 = this.analogSignal(b2, this.info(b2));
      if (a2 !== null) return a2;
    }
    return s;
  }
  /** Strongest side input: diodes only for repeaters (locking), any source for comparators. */
  sideInput(i, info) {
    const diodesOnly = info.kind === K.REPEATER;
    let best = 0;
    for (const d of [clockwise(info.facing), counterClockwise(info.facing)]) {
      const n = this.rel(i, d);
      const ni = this.info(n);
      let s = 0;
      if (diodesOnly) s = this.isDiode(ni) ? this.directSignal(n, ni, d) : 0;
      else if (ni.kind === K.REDSTONE_BLOCK) s = 15;
      else if (ni.kind === K.WIRE) s = ni.power;
      else if (this.isSignalSource(ni)) s = this.directSignal(n, ni, d);
      best = Math.max(best, s);
    }
    return best;
  }
  isLocked(i, info) {
    return info.kind === K.REPEATER && this.sideInput(i, info) > 0;
  }
  /** The diode in front isn't pointing back at this one. */
  shouldPrioritize(i, info) {
    const d = OPPOSITE2[info.facing];
    const front = this.info(this.rel(i, d));
    return this.isDiode(front) && front.facing !== d;
  }
  repeaterCheck(i, info) {
    if (this.isLocked(i, info)) return;
    const on = this.diodeInput(i, info) > 0;
    if (info.powered === on) return;
    if (this.rules.tickThisTickCheck && this.willTickThisTick(i)) return;
    const p = this.shouldPrioritize(i, info) ? P_EXTREMELY_HIGH : info.powered ? P_VERY_HIGH : P_HIGH;
    this.scheduleTick(i, info.delay * 2, p);
  }
  tickRepeater(i, info) {
    if (this.isLocked(i, info)) return;
    const on = this.diodeInput(i, info) > 0;
    if (info.powered && !on)
      this.setBlock(i, this.states.withBool(info.id, "powered", false), F.CLIENTS);
    else if (!info.powered) {
      this.setBlock(i, this.states.withBool(info.id, "powered", true), F.CLIENTS);
      if (!on) this.scheduleTick(i, info.delay * 2, P_VERY_HIGH);
    }
  }
  comparatorOutput(i, info) {
    const input = this.diodeInput(i, info);
    if (input === 0) return 0;
    const side = this.sideInput(i, info);
    if (side > input) return 0;
    return info.subtract ? input - side : input;
  }
  comparatorOn(i, info) {
    const input = this.diodeInput(i, info);
    if (input === 0) return false;
    const side = this.sideInput(i, info);
    return input > side || input === side && !info.subtract;
  }
  comparatorCheck(i, info) {
    if (this.rules.tickThisTickCheck && this.willTickThisTick(i)) return;
    const out = this.comparatorOutput(i, info);
    const cur = this.comparatorOut.get(i) ?? 0;
    if (out !== cur || info.powered !== this.comparatorOn(i, info)) {
      this.scheduleTick(i, 2, this.shouldPrioritize(i, info) ? P_HIGH : P_NORMAL);
    }
  }
  refreshComparator(i, info) {
    const out = this.comparatorOutput(i, info);
    const cur = this.comparatorOut.get(i) ?? 0;
    this.comparatorOut.set(i, out);
    if (cur === out && info.subtract) return;
    const on = this.comparatorOn(i, info);
    if (info.powered && !on)
      this.setBlock(i, this.states.withBool(info.id, "powered", false), F.CLIENTS);
    else if (!info.powered && on)
      this.setBlock(i, this.states.withBool(info.id, "powered", true), F.CLIENTS);
    this.updateDiodeFront(i, info);
  }
  /** DiodeBlock.updateNeighborsInFront. */
  updateDiodeFront(i, info) {
    const d = info.facing;
    const front = this.rel(i, OPPOSITE2[d]);
    this.neighborChanged(front, info.nameId, i);
    this.updateNeighborsAt(front, info.nameId, d);
  }
  /** Signal a comparator reads from a container or a block with a fill level, or null. */
  analogSignal(i, info) {
    const fromState = stateSignal(info.name, info.props);
    if (fromState !== null) return fromState;
    const slots = containerSlots(info.name);
    if (slots === 0) return null;
    const items = [...this.inventories.get(i) ?? []];
    let total = slots;
    if ((info.name === "chest" || info.name === "trapped_chest") && info.props.type !== "single") {
      const d = info.props.type === "left" ? clockwise(info.facing) : counterClockwise(info.facing);
      const other = this.rel(i, d);
      const oi = this.info(other);
      if (oi.nameId === info.nameId && oi.props.type !== "single") {
        items.push(...this.inventories.get(other) ?? []);
        total += slots;
      }
    }
    return containerSignal(items, total);
  }
  // ---------------------------------------------------------------- observers
  updateObserverFront(i, info) {
    const d = info.facing;
    const back = this.rel(i, OPPOSITE2[d]);
    this.neighborChanged(back, info.nameId, i);
    this.updateNeighborsAt(back, info.nameId, d);
  }
  // ---------------------------------------------------------------- levers, buttons, plates
  updateAttachedNeighbours(i, info) {
    this.updateNeighborsAt(i, info.nameId);
    this.updateNeighborsAt(this.rel(i, OPPOSITE2[connectedDir(info)]), info.nameId);
  }
  plateSignal(info) {
    return info.kind === K.WEIGHTED_PLATE ? Math.max(0, info.power) : info.powered ? 15 : 0;
  }
  plateTarget(i, info) {
    const n = this.plateEntities.get(i) ?? 0;
    if (n <= 0) return 0;
    if (info.kind === K.PLATE) return 15;
    const max = plateMaxWeight(info.name);
    return Math.ceil(Math.min(max, n) / max * 15);
  }
  /** BasePressurePlateBlock.checkPressed. */
  checkPlate(i, info, current) {
    const target = this.plateTarget(i, info);
    if (current !== target) {
      const s = info.kind === K.WEIGHTED_PLATE ? this.states.withPower(info.id, target) : this.states.withBool(info.id, "powered", target > 0);
      this.setBlock(i, s, F.CLIENTS);
      this.updateNeighborsAt(i, info.nameId);
      this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
    }
    if (target > 0) this.scheduleTick(i, info.kind === K.WEIGHTED_PLATE ? 10 : 20);
  }
  // ---------------------------------------------------------------- other consumers
  checkHopper(i, info) {
    const enabled = !this.hasNeighborSignal(i);
    if (enabled !== info.enabled) {
      this.setBlock(i, this.states.withBool(info.id, "enabled", enabled), F.INVISIBLE);
      this.hopperWake = true;
    }
  }
  checkBulb(i, info) {
    const powered = this.hasNeighborSignal(i);
    if (powered === info.powered) return;
    let s = info.id;
    if (!info.powered) s = this.states.withBool(s, "lit", !info.lit);
    this.setBlock(i, this.states.withBool(s, "powered", powered), UPDATE_ALL);
  }
  primeTnt(i) {
    this.event("tnt", i, "primed: explodes 80 ticks later (explosions are not simulated)");
    this.setBlock(i, this.AIR, UPDATE_ALL);
  }
  /** PoweredRailBlock: power travels up to 8 rails from a powered one. */
  updatePoweredRail(i, info) {
    const powered = this.hasNeighborSignal(i) || this.findRailSignal(i, info, true, 0) || this.findRailSignal(i, info, false, 0);
    if (powered === info.powered) return;
    this.setBlock(i, this.states.withBool(info.id, "powered", powered), UPDATE_ALL);
    this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
    if (/^ascending/.test(info.props.shape ?? ""))
      this.updateNeighborsAt(this.rel(i, UP), info.nameId);
  }
  findRailSignal(i, info, forward, depth) {
    if (depth >= 8) return false;
    let dx = 0;
    let dy = 0;
    let dz = 0;
    let flat = true;
    let shape = info.props.shape ?? "north_south";
    switch (shape) {
      case "north_south":
        dz = forward ? 1 : -1;
        break;
      case "east_west":
        dx = forward ? -1 : 1;
        break;
      case "ascending_east":
        if (forward) dx = -1;
        else {
          dx = 1;
          dy = 1;
          flat = false;
        }
        shape = "east_west";
        break;
      case "ascending_west":
        if (forward) {
          dx = -1;
          dy = 1;
          flat = false;
        } else dx = 1;
        shape = "east_west";
        break;
      case "ascending_north":
        if (forward) dz = 1;
        else {
          dz = -1;
          dy = 1;
          flat = false;
        }
        shape = "north_south";
        break;
      case "ascending_south":
        if (forward) {
          dz = 1;
          dy = 1;
          flat = false;
        } else dz = -1;
        shape = "north_south";
        break;
    }
    const n = i + dx + this.W * dz + this.W * this.D * dy;
    if (this.sameRailWithPower(n, info, forward, depth, shape)) return true;
    return flat && this.sameRailWithPower(this.rel(n, DOWN), info, forward, depth, shape);
  }
  sameRailWithPower(i, rail, forward, depth, shape) {
    const info = this.info(i);
    if (info.nameId !== rail.nameId) return false;
    const s = info.props.shape ?? "";
    if (shape === "east_west" && /north|south/.test(s)) return false;
    if (shape === "north_south" && /east|west/.test(s)) return false;
    if (!info.powered) return false;
    if (this.hasNeighborSignal(i)) return true;
    return this.findRailSignal(i, info, forward, depth + 1);
  }
  // ---------------------------------------------------------------- pistons
  /** PistonBaseBlock.isPushable; the simulated area's edge stands in for the world limits. */
  isPushable(i, move, allowDestroy, pistonFacing) {
    if (!this.valid(i) || !this.valid(this.rel(i, move))) return false;
    const info = this.info(i);
    if (info.kind === K.AIR) return true;
    if (info.kind === K.PISTON) {
      if (info.extended) return false;
    } else {
      if (info.push === PUSH.BLOCK) return false;
      if (info.push === PUSH.DESTROY) return allowDestroy;
      if (info.push === PUSH.PUSH_ONLY) return move === pistonFacing;
    }
    if (this.rules.noteBlockImmovable && info.kind === K.NOTE_BLOCK) return false;
    return !info.blockEntity;
  }
  pistonPowered(i, facing) {
    for (const d of ALL) if (d !== facing && this.levelSignal(this.rel(i, d), d) > 0) return true;
    if (this.levelSignal(i, DOWN) > 0) return true;
    const above = this.rel(i, UP);
    for (const d of ALL) if (d !== DOWN && this.levelSignal(this.rel(above, d), d) > 0) return true;
    return false;
  }
  checkIfExtend(i, info) {
    const d = info.facing;
    const powered = this.pistonPowered(i, d);
    if (powered && !info.extended) {
      if (new PistonStructure(this, i, d, true).resolve()) this.blockEvent(i, 0, d);
    } else if (!powered && info.extended) {
      const p2 = this.rel(i, d, 2);
      const s2 = this.info(p2);
      let type = 1;
      if (s2.kind === K.MOVING_PISTON && s2.facing === d) {
        const m = this.moving.get(p2);
        if (m && m.extending && (m.progressO < 0.5 || this.time === m.lastTicked || this.handlingTick))
          type = 2;
      }
      this.blockEvent(i, type, d);
    }
  }
  triggerEvent(i, type, param) {
    const info = this.info(i);
    if (info.kind === K.NOTE_BLOCK) {
      this.event("note", i, `${info.props.instrument ?? "harp"} ${info.props.note ?? "0"}`);
      return;
    }
    if (info.kind !== K.PISTON) return;
    const d = info.facing;
    const sticky = info.name === "sticky_piston";
    const extended = this.states.withBool(info.id, "extended", true);
    const powered = this.pistonPowered(i, d);
    if (powered && (type === 1 || type === 2)) {
      this.setBlock(i, extended, F.CLIENTS);
      return;
    }
    if (!powered && type === 0) return;
    if (type === 0) {
      if (!this.moveBlocks(i, d, true, sticky)) return;
      this.setBlock(i, extended, F.MOVED | UPDATE_ALL);
      return;
    }
    const front = this.rel(i, d);
    const inFront = this.moving.get(front);
    if (inFront) this.finalTick(inFront);
    const movingId = this.newState("moving_piston", {
      facing: DIR_NAMES[d],
      type: sticky ? "sticky" : "normal"
    });
    this.setBlock(i, movingId, F.INVISIBLE | F.KNOWN_SHAPE);
    const base = this.newState(
      info.name,
      {
        facing: DIR_NAMES[param & 7],
        extended: "false"
      },
      info.id
    );
    this.addMoving(i, base, d, false, true);
    this.updateNeighborsAt(i, this.states.info(movingId).nameId);
    this.updateNeighbourShapes(this.states.info(movingId), i, F.CLIENTS, 512);
    if (sticky) {
      const p2 = this.rel(i, d, 2);
      const s3 = this.info(p2);
      let spat = false;
      if (s3.kind === K.MOVING_PISTON) {
        const m = this.moving.get(p2);
        if (m && m.dir === d && m.extending) {
          this.finalTick(m);
          spat = true;
        }
      }
      if (!spat) {
        if (type !== 1 || s3.kind === K.AIR || !this.isPushable(p2, OPPOSITE2[d], false, d) || s3.push !== PUSH.NORMAL && s3.kind !== K.PISTON)
          this.removeBlock(front);
        else this.moveBlocks(i, d, false, sticky);
      }
    } else {
      this.removeBlock(front);
    }
  }
  /** A state the engine creates, with this version's properties for that block. */
  newState(name, props, like) {
    const base = like !== void 0 ? { ...this.states.info(like).props } : { ...this.defaults[name] ?? {} };
    for (const [k, v] of Object.entries(props)) if (k in base) base[k] = v;
    return this.states.idOfName(name, base);
  }
  moveBlocks(i, dir, extending, sticky) {
    const front = this.rel(i, dir);
    if (!extending && this.info(front).kind === K.PISTON_HEAD)
      this.setBlock(front, this.AIR, F.INVISIBLE | F.KNOWN_SHAPE);
    const res = new PistonStructure(this, i, dir, extending);
    if (!res.resolve()) return false;
    const toPush = res.toPush;
    const toDestroy = res.toDestroy;
    const map = /* @__PURE__ */ new Map();
    const moved = [];
    for (const p of toPush) {
      moved.push(this.cells[p]);
      map.set(p, this.cells[p]);
    }
    const order = [...map.keys()];
    const blockStates = [];
    const dir2 = extending ? dir : OPPOSITE2[dir];
    for (let k = toDestroy.length - 1; k >= 0; k--) {
      const p = toDestroy[k];
      const s = this.cells[p];
      this.event("break", p, this.states.info(s).name);
      this.setBlock(p, this.AIR, F.CLIENTS | F.KNOWN_SHAPE);
      blockStates.push(s);
    }
    const movingNormal = this.newState("moving_piston", { facing: DIR_NAMES[dir] });
    for (let k = toPush.length - 1; k >= 0; k--) {
      const from = toPush[k];
      const s = this.cells[from];
      const p = this.rel(from, dir2);
      map.delete(p);
      this.setBlock(p, movingNormal, F.MOVED | F.INVISIBLE);
      this.addMoving(p, moved[k], dir, extending, false);
      blockStates.push(s);
    }
    if (extending) {
      const type = sticky ? "sticky" : "normal";
      const head = this.newState("piston_head", {
        facing: DIR_NAMES[dir],
        type,
        short: "false"
      });
      const movingHead = this.newState("moving_piston", { facing: DIR_NAMES[dir], type });
      map.delete(front);
      this.setBlock(front, movingHead, F.MOVED | F.INVISIBLE);
      this.addMoving(front, head, dir, true, true);
    }
    const left = order.filter((p) => map.has(p));
    const leftOrder = this.javaHashOrder(
      left,
      left.map((p) => this.hashOf(p))
    );
    for (const p of leftOrder) this.setBlock(p, this.AIR, F.MOVED | F.KNOWN_SHAPE | F.CLIENTS);
    const airInfo = this.states.info(this.AIR);
    for (const p of leftOrder) {
      this.updateIndirectNeighbourShapes(this.states.info(map.get(p)), p, F.CLIENTS, 512);
      this.updateNeighbourShapes(airInfo, p, F.CLIENTS, 512);
    }
    let j = 0;
    for (let k = toDestroy.length - 1; k >= 0; k--) {
      const s = this.states.info(blockStates[j++]);
      const p = toDestroy[k];
      this.updateIndirectNeighbourShapes(s, p, F.CLIENTS, 512);
      this.updateNeighborsAt(p, s.nameId);
    }
    for (let k = toPush.length - 1; k >= 0; k--)
      this.updateNeighborsAt(
        toPush[k],
        this.states.info(blockStates[j++]).nameId
      );
    if (extending) this.updateNeighborsAt(front, this.states.nameIdOf("piston_head"));
    return true;
  }
  addMoving(i, state, dir, extending, source) {
    const old = this.moving.get(i);
    if (old) old.removed = true;
    const m = {
      pos: i,
      state,
      dir,
      extending,
      source,
      progress: 0,
      progressO: 0,
      lastTicked: 0,
      removed: false
    };
    this.moving.set(i, m);
    this.pendingTickers.push(m);
    this.markChanged(i);
  }
  removeMoving(m) {
    m.removed = true;
    if (this.moving.get(m.pos) === m) this.moving.delete(m.pos);
  }
  /** PistonMovingBlockEntity.tick. */
  tickMoving(m) {
    m.lastTicked = this.time;
    m.progressO = m.progress;
    if (m.progressO >= 1) {
      this.removeMoving(m);
      if (this.info(m.pos).kind === K.MOVING_PISTON) {
        const s = this.updateFromNeighbourShapes(m.state, m.pos);
        if (this.states.kind(s) === K.AIR) {
          this.setBlock(m.pos, m.state, F.MOVED | F.KNOWN_SHAPE | F.INVISIBLE);
          this.updateOrDestroy(m.state, s, m.pos, UPDATE_ALL, 512);
        } else {
          this.setBlock(m.pos, s, F.MOVED | UPDATE_ALL);
          this.neighborChanged(m.pos, this.states.info(s).nameId, m.pos);
        }
      }
      this.markChanged(m.pos);
    } else {
      m.progress = Math.min(1, m.progress + 0.5);
    }
  }
  /** PistonMovingBlockEntity.finalTick: land the block now. */
  finalTick(m) {
    if (m.progressO >= 1) return;
    m.progress = 1;
    m.progressO = 1;
    this.removeMoving(m);
    if (this.info(m.pos).kind === K.MOVING_PISTON) {
      const s = m.source ? this.AIR : this.updateFromNeighbourShapes(m.state, m.pos);
      this.setBlock(m.pos, s, UPDATE_ALL);
      this.neighborChanged(m.pos, this.states.info(s).nameId, m.pos);
    }
    this.markChanged(m.pos);
  }
  // ---------------------------------------------------------------- falling blocks
  /** FallingBlock.isFree: what a falling block drops through. */
  isFree(info) {
    if (info.kind === K.AIR || info.kind === K.LIQUID) return true;
    if (info.name === "fire" || info.name === "soul_fire") return true;
    return this.rules.fallThroughReplaceable && info.replaceable;
  }
  /** FallingBlockEntity.fall: the block becomes an entity, leaving its water (or air) behind. */
  spawnFalling(i, info, cancelDrop) {
    const [x, y, z3] = this.coords(i);
    const state = info.waterloggable ? this.states.withBool(info.id, "waterlogged", false) : info.id;
    this.falling.push({ id: this.nextEntityId++, x, z: z3, y, vy: 0, state, time: 0, cancelDrop });
    if (this.rules.fallRemovesAtOnce) this.setBlock(i, this.liquidBlock(info.fluid), UPDATE_ALL);
  }
  /** PointedDripstoneBlock.spawnFallingStalactite: the stalactite falls down to its tip. */
  spawnFallingStalactite(i) {
    let p = i;
    let s = this.info(p);
    while (s.kind === K.POINTED_DRIPSTONE && dripstoneTip(s) === DOWN) {
      this.spawnFalling(p, s, false);
      if (s.props.thickness === "tip" || s.props.thickness === "tip_merge") break;
      p = this.rel(p, DOWN);
      s = this.info(p);
    }
  }
  /** Collision top of a cell, a moving block counting as the block it carries. */
  collisionTop(i) {
    const info = this.info(i);
    if (info.kind !== K.MOVING_PISTON) return info.collision;
    const m = this.moving.get(i);
    return m ? this.states.info(m.state).collision : 0;
  }
  /** Entity.move, straight down its column: the highest collision top it reaches stops it. */
  moveFalling(e) {
    const from = e.y;
    let to = from + e.vy;
    let hit = false;
    if (e.vy < 0) {
      for (let cy = Math.floor(from); cy >= Math.floor(to) - 1; cy--) {
        const c = this.index(e.x, cy, e.z);
        if (!this.valid(c)) continue;
        const h = this.collisionTop(c);
        if (h <= 0) continue;
        const top = cy + h;
        if (top <= from + 1e-7 && top > to) {
          to = top;
          hit = true;
        }
      }
    }
    e.y = to;
    return hit;
  }
  canBeReplacedByFalling(info) {
    if (!info.replaceable) return false;
    return info.name !== "snow" || Number(info.props.layers ?? 1) <= 1;
  }
  /** FallingBlockEntity.tick; false once it is gone (landed, broke, or left the area). */
  tickFalling(e) {
    const st = this.states.info(e.state);
    if (st.kind === K.AIR) return false;
    if (!this.rules.fallRemovesAtOnce && e.time === 0) {
      e.time++;
      const start = this.index(e.x, Math.round(e.y), e.z);
      if (this.info(start).nameId !== st.nameId) return false;
      this.setBlock(start, this.liquidBlock(this.info(start).fluid), UPDATE_ALL);
    } else e.time++;
    const fromY = e.y;
    e.vy -= 0.04;
    const onGround = this.moveFalling(e);
    if (e.y < -1) {
      this.event("left-area", this.index(e.x, Math.max(-1, Math.floor(fromY)), e.z), st.name);
      return false;
    }
    let cell = this.index(e.x, Math.floor(e.y), e.z);
    const powder = st.falls === FALL.CONCRETE_POWDER;
    let inWater = powder && isWaterType(this.info(cell).fluid.type);
    if (powder && !inWater && e.vy * e.vy > 1) {
      for (let cy = Math.floor(fromY); cy > Math.floor(e.y); cy--) {
        const c = this.index(e.x, cy, e.z);
        if (this.info(c).fluid.type === FL.WATER) {
          cell = c;
          inWater = true;
          break;
        }
      }
    }
    if (!onGround && !inWater) {
      if (e.time > 600) {
        this.event("break", cell, `${st.name} (fell for too long)`);
        return false;
      }
      e.vy *= 0.98;
      return true;
    }
    const here = this.info(cell);
    e.vy *= -0.5;
    if (here.kind === K.MOVING_PISTON) {
      e.vy *= 0.98;
      return true;
    }
    if (e.cancelDrop) {
      this.event("break", cell, `${st.name} (shattered)`);
      return false;
    }
    const free = this.isFree(this.info(this.rel(cell, DOWN))) && !(powder && inWater);
    if (this.canBeReplacedByFalling(here) && this.canSurvive(cell, st) && !free) {
      let state = e.state;
      if (st.waterloggable && here.fluid.type === FL.WATER)
        state = this.states.withBool(state, "waterlogged", true);
      if (this.setBlock(cell, state, UPDATE_ALL)) {
        this.event("land", cell, st.name);
        if (powder && this.info(cell).nameId === st.nameId) {
          if (isWaterType(here.fluid.type) || this.touchesWater(cell))
            this.setBlock(cell, this.concreteOf(st), UPDATE_ALL);
        }
        return false;
      }
    }
    this.event("break", cell, `${st.name} (dropped as an item on ${here.name})`);
    return false;
  }
  /** ConcretePowderBlock.touchesLiquid: water on any side but below (unless in water). */
  touchesWater(i) {
    const self = this.info(i);
    for (const d of ALL) {
      if (d === DOWN && !isWaterType(self.fluid.type)) continue;
      const n = this.info(this.rel(i, d));
      if (isWaterType(n.fluid.type) && (n.faces & 1 << OPPOSITE2[d]) === 0)
        return true;
    }
    return false;
  }
  concreteOf(info) {
    return this.states.idOfName(info.name.replace(/_powder$/, ""));
  }
  // ---------------------------------------------------------------- fluids (FlowingFluid)
  isSource(f) {
    return f.type === FL.WATER || f.type === FL.LAVA;
  }
  /** Water every 5 gt, lava every 30 (the overworld; lava's random slowdown isn't simulated). */
  fluidTickDelay(type) {
    return isLavaType(type) ? 30 : 5;
  }
  /** FluidState.createLegacyBlock. */
  liquidBlock(f) {
    if (f.type === FL.EMPTY) return this.AIR;
    return this.states.idOfName(isWaterType(f.type) ? "water" : "lava", {
      level: String(legacyLevel(f))
    });
  }
  fluidOfFamily(lava, amount, falling) {
    return { type: lava ? FL.FLOWING_LAVA : FL.FLOWING_WATER, amount, falling };
  }
  sameFamily(f, lava) {
    return lava ? isLavaType(f.type) : isWaterType(f.type);
  }
  isSourceOf(f, lava) {
    return f.type === (lava ? FL.LAVA : FL.WATER);
  }
  /**
   * FlowingFluid.canPassThroughWall: neither block's collision shape is a full cube, and
   * neither covers the face between them.
   */
  canPassThroughWall(d, from, to) {
    if (from.faces === 63 || to.faces === 63) return false;
    if (from.collision === 0 && to.collision === 0) return true;
    return (from.faces & 1 << d) === 0 && (to.faces & 1 << OPPOSITE2[d]) === 0;
  }
  /** FlowingFluid.canHoldFluid: a fluid can go into this block (washing it away). */
  canHoldFluid(info, type) {
    if (info.waterloggable) return type === FL.WATER;
    if (info.holdsNoFluid) return false;
    return !(info.solid && info.name !== "cobweb" && info.name !== "bamboo_sapling");
  }
  /** Fluid.canBeReplacedWith: water gives way only to lava from above, lava to water. */
  canBeReplacedWith(n, type, d) {
    const f = this.info(n).fluid;
    if (f.type === FL.EMPTY) return true;
    if (isWaterType(f.type)) return d === DOWN && !isWaterType(type);
    return this.fluidHeight(n) >= 0.44444445 && isWaterType(type);
  }
  /** FluidState.getHeight. */
  fluidHeight(n) {
    const f = this.info(n).fluid;
    if (f.type === FL.EMPTY) return 0;
    if (this.sameFamily(this.info(this.rel(n, UP)).fluid, isLavaType(f.type))) return 1;
    return f.amount / 9;
  }
  canSpreadTo(i, d, n, type) {
    if (!this.valid(n)) return false;
    const to = this.info(n);
    return this.canBeReplacedWith(n, type, d) && this.canPassThroughWall(d, this.info(i), to) && this.canHoldFluid(to, type);
  }
  /** FlowingFluid.canPassThrough, for the spread search. */
  canPassThrough(i, d, n, type, lava) {
    if (!this.valid(n)) return false;
    const to = this.info(n);
    return !this.isSourceOf(to.fluid, lava) && this.canPassThroughWall(d, this.info(i), to) && this.canHoldFluid(to, type);
  }
  /** FlowingFluid.isWaterHole: the fluid can fall down from p. */
  isWaterHole(p, type, lava) {
    const b = this.rel(p, DOWN);
    if (!this.valid(b)) return false;
    const below = this.info(b);
    if (!this.canPassThroughWall(DOWN, this.info(p), below)) return false;
    return this.sameFamily(below.fluid, lava) || this.canHoldFluid(below, type);
  }
  /** FlowingFluid.getNewLiquid: what this cell should hold, from its neighbours. */
  newLiquid(i, lava) {
    const here = this.info(i);
    let amount = 0;
    let sources = 0;
    for (const d of HORIZONTAL) {
      const ni = this.info(this.rel(i, d));
      if (this.sameFamily(ni.fluid, lava) && this.canPassThroughWall(d, here, ni)) {
        if (this.isSourceOf(ni.fluid, lava)) sources++;
        amount = Math.max(amount, ni.fluid.amount);
      }
    }
    if (!lava && sources >= 2) {
      const below = this.info(this.rel(i, DOWN));
      if (below.solid || below.fluid.type === FL.WATER)
        return { type: FL.WATER, amount: 8, falling: false };
    }
    const above = this.info(this.rel(i, UP));
    if (this.sameFamily(above.fluid, lava) && this.canPassThroughWall(UP, here, above))
      return this.fluidOfFamily(lava, 8, true);
    const k = amount - (lava ? 2 : 1);
    return k <= 0 ? { type: FL.EMPTY, amount: 0, falling: false } : this.fluidOfFamily(lava, k, false);
  }
  /** FlowingFluid.tick. */
  tickFluid(i) {
    let f = this.info(i).fluid;
    if (!this.isSource(f)) {
      const next = this.newLiquid(i, isLavaType(f.type));
      if (next.type === FL.EMPTY) {
        f = next;
        this.setBlock(i, this.AIR, UPDATE_ALL);
      } else if (next.type !== f.type || next.amount !== f.amount || next.falling !== f.falling) {
        f = next;
        const b = this.liquidBlock(next);
        this.setBlock(i, b, F.CLIENTS);
        this.scheduleFluidTick(i, next.type, this.fluidTickDelay(next.type));
        this.updateNeighborsAt(i, this.states.info(b).nameId);
      }
    }
    this.spreadFluid(i, f);
  }
  /** FlowingFluid.spread: down first, then to the sides (toward the nearest drop). */
  spreadFluid(i, f) {
    if (f.type === FL.EMPTY) return;
    const lava = isLavaType(f.type);
    const b = this.rel(i, DOWN);
    const down = this.newLiquid(b, lava);
    if (this.canSpreadTo(i, DOWN, b, down.type)) {
      this.spreadTo(b, DOWN, down, lava);
      if (this.sourceNeighbours(i, lava) >= 3) this.spreadToSides(i, f);
    } else if (this.isSource(f) || !this.isWaterHole(i, down.type, lava)) {
      this.spreadToSides(i, f);
    }
  }
  sourceNeighbours(i, lava) {
    let n = 0;
    for (const d of HORIZONTAL) if (this.isSourceOf(this.info(this.rel(i, d)).fluid, lava)) n++;
    return n;
  }
  spreadToSides(i, f) {
    const lava = isLavaType(f.type);
    const amount = f.falling ? 7 : f.amount - (lava ? 2 : 1);
    if (amount <= 0) return;
    for (const [d, nf] of this.getSpread(i, lava)) {
      const n = this.rel(i, d);
      if (this.canSpreadTo(i, d, n, nf.type)) this.spreadTo(n, d, nf, lava);
    }
  }
  /** FlowingFluid.getSpread: the sides closest to a way down, in EnumMap order (N, S, W, E). */
  getSpread(i, lava) {
    let best = 1e3;
    let out = [];
    const flowing = lava ? FL.FLOWING_LAVA : FL.FLOWING_WATER;
    for (const d of HORIZONTAL) {
      const n = this.rel(i, d);
      if (!this.valid(n)) continue;
      const nf = this.newLiquid(n, lava);
      if (!this.canPassThrough(i, d, n, nf.type, lava)) continue;
      const j = this.isWaterHole(n, flowing, lava) ? 0 : this.slopeDistance(n, 1, OPPOSITE2[d], lava);
      if (j < best) out = [];
      if (j <= best) {
        out.push([d, nf]);
        best = j;
      }
    }
    return out.sort((a, b) => a[0] - b[0]);
  }
  /** FlowingFluid.getSlopeDistance: steps to the nearest drop (water looks 4 ahead, lava 2). */
  slopeDistance(p, depth, back, lava) {
    let best = 1e3;
    const flowing = lava ? FL.FLOWING_LAVA : FL.FLOWING_WATER;
    for (const d of HORIZONTAL) {
      if (d === back) continue;
      const n = this.rel(p, d);
      if (!this.canPassThrough(p, d, n, flowing, lava)) continue;
      if (this.isWaterHole(n, flowing, lava)) return depth;
      if (depth < (lava ? 2 : 4)) {
        const j = this.slopeDistance(n, depth + 1, OPPOSITE2[d], lava);
        if (j < best) best = j;
      }
    }
    return best;
  }
  /** FlowingFluid.spreadTo (and LavaFluid's: lava falling on water makes stone). */
  spreadTo(n, d, nf, lava) {
    const ni = this.info(n);
    if (lava && d === DOWN && isWaterType(ni.fluid.type)) {
      if (ni.kind === K.LIQUID) this.setBlock(n, this.states.idOf("minecraft:stone"), UPDATE_ALL);
      return;
    }
    if (ni.waterloggable) {
      if (ni.fluid.type !== FL.WATER && nf.type === FL.WATER) {
        this.setBlock(n, this.states.withBool(ni.id, "waterlogged", true), UPDATE_ALL);
        this.scheduleFluidTick(n, FL.WATER, this.fluidTickDelay(FL.WATER));
      }
      return;
    }
    if (ni.kind !== K.AIR && ni.kind !== K.LIQUID && !ni.replaceable)
      this.event("break", n, `${ni.name} (${lava ? "burnt by lava" : "washed away"})`);
    this.setBlock(n, this.liquidBlock(nf), UPDATE_ALL);
  }
  /** LiquidBlock.shouldSpreadLiquid: lava touching water turns to obsidian or cobblestone. */
  shouldSpreadLiquid(i, info) {
    if (!isLavaType(info.fluid.type)) return true;
    const soulSoil = this.info(this.rel(i, DOWN)).name === "soul_soil";
    for (const d of [UP, NORTH, SOUTH, WEST, EAST]) {
      const n = this.info(this.rel(i, d));
      if (isWaterType(n.fluid.type)) {
        const source = this.isSource(info.fluid);
        if (!source && !this.rules.shapeSurvival && Number(info.props.level ?? 0) > 4) return true;
        const block = source ? "minecraft:obsidian" : "minecraft:cobblestone";
        this.setBlock(i, this.states.idOf(block), UPDATE_ALL);
        return false;
      }
      if (soulSoil && n.name === "blue_ice") {
        this.setBlock(i, this.states.idOfName("basalt", { axis: "y" }), UPDATE_ALL);
        return false;
      }
    }
    return true;
  }
  // ---------------------------------------------------------------- containers and hoppers
  /** The inventory at a cell, as a Container (a double chest is both halves, right one first). */
  containerAt(i) {
    if (!this.valid(i)) return null;
    const info = this.info(i);
    const size = containerSlots(info.name);
    if (size === 0 || info.name === "brewing_stand") return null;
    const cells = [i];
    if ((info.name === "chest" || info.name === "trapped_chest") && info.props.type !== "single") {
      const d = info.props.type === "left" ? clockwise(info.facing) : counterClockwise(info.facing);
      const other = this.rel(i, d);
      const oi = this.info(other);
      const want = info.props.type === "left" ? "right" : "left";
      if (oi.nameId === info.nameId && oi.props.type === want && oi.facing === info.facing) {
        if (info.props.type === "right") cells.push(other);
        else cells.unshift(other);
      }
    }
    return { cells, size, name: info.name };
  }
  slots(i, size) {
    let s = this.inventories.get(i);
    if (!s) {
      s = Array.from({ length: size }, () => null);
      this.inventories.set(i, s);
    }
    return s;
  }
  getItem(c, k) {
    const inv = this.inventories.get(c.cells[Math.floor(k / c.size)]);
    return inv?.[k % c.size] ?? null;
  }
  setItem(c, k, stack) {
    this.slots(c.cells[Math.floor(k / c.size)], c.size)[k % c.size] = stack;
  }
  isEmptyContainer(c) {
    for (let k = 0; k < c.size * c.cells.length; k++) if (this.getItem(c, k)) return false;
    return true;
  }
  /** WorldlyContainer.getSlotsForFace (furnaces), every slot for the rest. */
  slotsFor(c, side) {
    if (/(^|_)(furnace|smoker)$/.test(c.name)) {
      if (side === null) return [0, 1, 2];
      return side === DOWN ? [2, 1] : side === UP ? [0] : [1];
    }
    return Array.from({ length: c.size * c.cells.length }, (_, k) => k);
  }
  canPlaceItem(c, k, stack, side) {
    const id = stack.id.replace(/^minecraft:/, "");
    if (c.name.endsWith("shulker_box") && /shulker_box$/.test(id)) return false;
    if (/(^|_)(furnace|smoker)$/.test(c.name)) {
      if (k === 2) return false;
      if (k === 1) {
        const fuel = this.getItem(c, 1);
        return FUEL.test(id) || id === "bucket" && fuel?.id !== "minecraft:bucket";
      }
    }
    void side;
    return true;
  }
  canTakeItem(c, k, stack, side) {
    if (/(^|_)(furnace|smoker)$/.test(c.name) && side === DOWN && k === 1)
      return stack.id === "minecraft:water_bucket" || stack.id === "minecraft:bucket";
    return true;
  }
  /** The container changed: comparators reading it update (BlockEntity.setChanged). */
  containerChanged(c) {
    this.hopperWake = true;
    for (const cell of c.cells) this.updateNeighbourForOutputSignal(cell, this.info(cell).nameId);
  }
  /** HopperBlockEntity.addItem: put a stack in, slot by slot; returns what didn't fit. */
  addItem(source, dest, stack, side) {
    for (const k of this.slotsFor(dest, side)) {
      if (stack.count <= 0) break;
      this.tryMoveInItem(source, dest, stack, k, side);
    }
    return stack;
  }
  tryMoveInItem(source, dest, stack, k, side) {
    if (!this.canPlaceItem(dest, k, stack, side)) return;
    const cur = this.getItem(dest, k);
    const wasEmpty = this.isEmptyContainer(dest);
    let moved = false;
    if (!cur) {
      this.setItem(dest, k, { ...stack });
      stack.count = 0;
      moved = true;
    } else if (sameItem(cur, stack) && cur.count < maxStackSize(cur.id)) {
      const n = Math.min(stack.count, maxStackSize(cur.id) - cur.count);
      stack.count -= n;
      cur.count += n;
      moved = n > 0;
    }
    if (!moved) return;
    const dh = dest.name === "hopper" ? this.hoppers.get(dest.cells[0]) : void 0;
    if (wasEmpty && dh && dh.cooldown <= 8) {
      const sh = source !== null ? this.hoppers.get(source) : void 0;
      dh.cooldown = 8 - (sh && dh.tickedGameTime >= sh.tickedGameTime ? 1 : 0);
    }
    this.containerChanged(dest);
  }
  isFull(c, side) {
    for (const k of this.slotsFor(c, side)) {
      const s = this.getItem(c, k);
      if (!s || s.count < maxStackSize(s.id)) return false;
    }
    return true;
  }
  /** HopperBlockEntity.pushItemsTick, for every hopper. True when one moved an item. */
  tickHoppers() {
    let moved = false;
    for (const [i, h] of this.hoppers) {
      const info = this.info(i);
      if (info.kind !== K.HOPPER) {
        this.hoppers.delete(i);
        continue;
      }
      h.cooldown--;
      h.tickedGameTime = this.time;
      if (h.cooldown > 0) continue;
      h.cooldown = 0;
      if (!info.enabled) continue;
      const self = { cells: [i], size: 5, name: "hopper" };
      let ok = false;
      if (!this.isEmptyContainer(self)) ok = this.ejectItems(i, info, self);
      if (!this.isFull(self, null)) ok = this.suckInItems(i, self) || ok;
      if (ok) {
        h.cooldown = 8;
        this.containerChanged(self);
        moved = true;
      }
    }
    return moved;
  }
  ejectItems(i, info, self) {
    const target = this.containerAt(this.rel(i, info.facing));
    if (!target) return false;
    const side = OPPOSITE2[info.facing];
    if (this.isFull(target, side)) return false;
    for (let k = 0; k < self.size; k++) {
      const st = this.getItem(self, k);
      if (!st) continue;
      const rest = this.addItem(i, target, { ...st, count: 1 }, side);
      if (rest.count === 0) {
        st.count--;
        if (st.count <= 0) this.setItem(self, k, null);
        return true;
      }
    }
    return false;
  }
  /** HopperBlockEntity.suckInItems: one item from the container above (item entities aren't simulated). */
  suckInItems(i, self) {
    const src = this.containerAt(this.rel(i, UP));
    if (!src) return false;
    for (const k of this.slotsFor(src, DOWN)) {
      const st = this.getItem(src, k);
      if (!st || !this.canTakeItem(src, k, st, DOWN)) continue;
      const srcCell = src.name === "hopper" ? src.cells[0] : null;
      const rest = this.addItem(srcCell, self, { ...st, count: 1 }, null);
      if (rest.count === 0) {
        st.count--;
        if (st.count <= 0) this.setItem(src, k, null);
        this.containerChanged(src);
        return true;
      }
    }
    return false;
  }
  /** DispenserBlock.dispenseFrom / DropperBlock.dispenseFrom. */
  dispenseFrom(i, info) {
    const self = this.containerAt(i) ?? { cells: [i], size: 9, name: info.name };
    let k = -1;
    for (let s = 0; s < 9; s++)
      if (this.getItem(self, s)) {
        k = s;
        break;
      }
    if (k < 0) {
      this.event("dispense", i, `${info.name} is empty`);
      return;
    }
    const st = this.getItem(self, k);
    const front = this.rel(i, info.facing);
    const id = st.id.replace(/^minecraft:/, "");
    if (info.name === "dropper") {
      const target = this.containerAt(front);
      if (target) {
        const rest = this.addItem(i, target, { ...st, count: 1 }, OPPOSITE2[info.facing]);
        if (rest.count > 0) return;
      } else this.event("dispense", i, `dropper drops ${id}`);
      this.shrink(self, k, st);
      return;
    }
    if (id === "water_bucket" || id === "lava_bucket") {
      if (this.emptyBucket(front, id === "water_bucket")) {
        this.consumeWithRemainder(self, k, st, "minecraft:bucket");
        return;
      }
    } else if (id === "bucket") {
      const filled = this.pickupFluid(front);
      if (filled) {
        this.consumeWithRemainder(self, k, st, filled);
        return;
      }
    } else if (id === "tnt") {
      this.event("tnt", front, "primed TNT dispensed (explosions are not simulated)");
      this.shrink(self, k, st);
      return;
    } else if (id === "flint_and_steel") {
      if (this.info(front).kind === K.TNT) this.primeTnt(front);
      else this.event("dispense", i, "flint and steel (fire is not simulated)");
      this.containerChanged(self);
      return;
    }
    this.event("dispense", i, `${info.name} shoots ${id}`);
    this.shrink(self, k, st);
  }
  shrink(c, k, st) {
    st.count--;
    if (st.count <= 0) this.setItem(c, k, null);
    this.containerChanged(c);
  }
  /** DefaultDispenseItemBehavior.consumeWithRemainder: the bucket comes back. */
  consumeWithRemainder(c, k, st, remainder) {
    st.count--;
    if (st.count <= 0) this.setItem(c, k, { id: remainder, count: 1 });
    else {
      const rest = this.addItem(null, c, { id: remainder, count: 1 }, null);
      if (rest.count > 0) this.event("dispense", c.cells[0], `drops ${remainder}`);
    }
    this.containerChanged(c);
  }
  /** BucketItem.emptyContents. */
  emptyBucket(n, water) {
    if (!this.valid(n)) return false;
    const info = this.info(n);
    const fits = info.replaceable || !info.solid;
    if (info.waterloggable && water) {
      if (info.fluid.type !== FL.WATER) {
        this.setBlock(n, this.states.withBool(info.id, "waterlogged", true), UPDATE_ALL);
        this.scheduleFluidTick(n, FL.WATER, this.fluidTickDelay(FL.WATER));
      }
      return true;
    }
    if (info.kind !== K.AIR && !fits) return false;
    if (fits && info.kind !== K.LIQUID && info.kind !== K.AIR) this.destroyBlock(n);
    const src = water ? { type: FL.WATER, amount: 8, falling: false } : { type: FL.LAVA, amount: 8, falling: false };
    this.setBlock(n, this.liquidBlock(src), UPDATE_ALL | 8);
    return true;
  }
  /** BucketPickup.pickupBlock: a source block (or a waterlogged block's water) into a bucket. */
  pickupFluid(n) {
    if (!this.valid(n)) return null;
    const info = this.info(n);
    if (info.kind === K.LIQUID && this.isSource(info.fluid)) {
      this.setBlock(n, this.AIR, UPDATE_ALL | 8);
      return info.fluid.type === FL.WATER ? "minecraft:water_bucket" : "minecraft:lava_bucket";
    }
    if (info.waterloggable && info.fluid.type === FL.WATER) {
      this.setBlock(n, this.states.withBool(info.id, "waterlogged", false), UPDATE_ALL);
      return "minecraft:water_bucket";
    }
    return null;
  }
  /** Items in a container block, by slot (null when it holds none). */
  inventoryAt(i) {
    const inv = this.inventories.get(i);
    return inv && inv.some((s) => s) ? inv.map((s) => s ? { ...s } : null) : null;
  }
  // ---------------------------------------------------------------- lecterns
  /** LecternBlock.changePowered: powers the block below it. */
  lecternPowered(i, info, on) {
    this.setBlock(i, this.states.withBool(info.id, "powered", on), UPDATE_ALL);
    this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
  }
  // ---------------------------------------------------------------- player actions
  /** Right-click: flip a lever, press a button, cycle a repeater, toggle a comparator or door. */
  use(i) {
    const info = this.info(i);
    switch (info.kind) {
      case K.LEVER: {
        const s = this.states.withBool(info.id, "powered", !info.powered);
        this.setBlock(i, s, UPDATE_ALL);
        this.updateAttachedNeighbours(i, this.states.info(s));
        return true;
      }
      case K.BUTTON: {
        if (info.powered) return false;
        const s = this.states.withBool(info.id, "powered", true);
        this.setBlock(i, s, UPDATE_ALL);
        this.updateAttachedNeighbours(i, this.states.info(s));
        this.scheduleTick(i, buttonTicks(info.name));
        return true;
      }
      case K.REPEATER:
        this.setBlock(
          i,
          this.states.with(info.id, "delay", String(info.delay % 4 + 1)),
          UPDATE_ALL
        );
        return true;
      case K.COMPARATOR: {
        const s = this.states.with(info.id, "mode", info.subtract ? "compare" : "subtract");
        this.setBlock(i, s, F.CLIENTS);
        this.refreshComparator(i, this.states.info(s));
        return true;
      }
      case K.DOOR:
      case K.TRAPDOOR:
      case K.FENCE_GATE:
        if (/^iron_/.test(info.name)) return false;
        this.setBlock(i, this.states.withBool(info.id, "open", !info.open), F.CLIENTS | 8);
        return true;
      case K.NOTE_BLOCK: {
        const note = info.props.note;
        const flags = this.rules.noteBlockState ? UPDATE_ALL : F.CLIENTS | F.KNOWN_SHAPE;
        if (note !== void 0)
          this.setBlock(
            i,
            this.states.with(info.id, "note", String((Number(note) + 1) % 25)),
            flags
          );
        if (this.info(this.rel(i, UP)).kind === K.AIR) this.blockEvent(i, 0, 0);
        return true;
      }
      case K.DAYLIGHT: {
        const s = this.states.withBool(info.id, "inverted", info.props.inverted !== "true");
        this.setBlock(i, s, F.CLIENTS);
        this.setPower(i, 15 - Math.max(0, info.power));
        return true;
      }
      case K.LECTERN:
        if (info.props.has_book !== "true" || info.powered) return false;
        this.lecternPowered(i, info, true);
        this.scheduleTick(i, 2);
        return true;
      case K.TRAPPED_CHEST:
        this.setChestOpeners(i, this.chestOpenersAt(i) > 0 ? 0 : 1);
        return true;
      default:
        return false;
    }
  }
  /**
   * What a player does to set a block off, for the viewer: right-click (see use), step on a
   * pressure plate or off it, shoot a target (its power from where the arrow hits: `hit` is the
   * point on the block, 0–1, and the face), ride a minecart onto a detector rail, strike a
   * lightning rod, make a sculk sensor hear something, ring a bell, light TNT.
   */
  activate(i, hit) {
    const info = this.info(i);
    switch (info.kind) {
      case K.PLATE:
      case K.WEIGHTED_PLATE:
        this.setPlateEntities(i, this.plateEntitiesAt(i) > 0 ? 0 : 1);
        if (this.plateEntitiesAt(i) > 0 && this.plateSignal(info) === 0)
          this.checkPlate(i, info, 0);
        return true;
      case K.TARGET: {
        let power = 15;
        if (hit) {
          const [x, y, z3] = hit.point.map((v) => Math.abs(v - Math.floor(v) - 0.5));
          const axis2 = axisOf(hit.face);
          const d = axis2 === 1 ? Math.max(x, z3) : axis2 === 2 ? Math.max(x, y) : Math.max(y, z3);
          power = Math.max(1, Math.ceil(15 * Math.min(1, Math.max(0, (0.5 - d) / 0.5))));
        }
        this.hitTarget(i, power, 20);
        return true;
      }
      case K.RAIL:
        if (info.name !== "detector_rail") return false;
        this.setBlock(i, this.states.withBool(info.id, "powered", !info.powered), UPDATE_ALL);
        this.updateNeighborsAt(i, info.nameId);
        this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
        this.updateNeighbourForOutputSignal(i, info.nameId);
        return true;
      case K.LIGHTNING_ROD:
        if (info.powered) return false;
        this.setBlock(i, this.states.withBool(info.id, "powered", true), UPDATE_ALL);
        this.updateNeighborsAt(this.rel(i, OPPOSITE2[info.facing]), info.nameId);
        this.scheduleTick(i, 8);
        return true;
      case K.SCULK_SENSOR: {
        if (info.props.sculk_sensor_phase !== "inactive" && info.props.sculk_sensor_phase !== void 0)
          return false;
        let s = this.states.withPower(info.id, 15);
        s = this.states.with(s, "sculk_sensor_phase", "active");
        this.setBlock(i, s, UPDATE_ALL);
        this.scheduleTick(i, info.name === "calibrated_sculk_sensor" ? 10 : 30);
        this.updateNeighborsAt(i, info.nameId);
        this.updateNeighborsAt(this.rel(i, DOWN), info.nameId);
        return true;
      }
      case K.BELL:
        this.event("bell", i);
        return true;
      case K.TNT:
        this.primeTnt(i);
        return true;
      default:
        return this.use(i);
    }
  }
  /** Players looking into a chest, both halves of a double one: a trapped chest powers by it. */
  setChestOpeners(i, n) {
    const count = Math.max(0, Math.floor(n));
    for (const cell of this.containerAt(i)?.cells ?? [i]) {
      if ((this.openers.get(cell) ?? 0) === count) continue;
      this.openers.set(cell, count);
      const ci = this.info(cell);
      if (ci.kind !== K.TRAPPED_CHEST) continue;
      this.updateNeighborsAt(cell, ci.nameId);
      this.updateNeighborsAt(this.rel(cell, DOWN), ci.nameId);
    }
  }
  /** Players looking into a chest. */
  chestOpenersAt(i) {
    return this.openers.get(i) ?? 0;
  }
  /** Entities standing on a pressure plate (weighted plates count them). */
  setPlateEntities(i, count) {
    this.plateEntities.set(i, Math.max(0, count));
  }
  plateEntitiesAt(i) {
    return this.plateEntities.get(i) ?? 0;
  }
  /** A projectile hits a target block: power for `ticks` (arrows 20, others 8). */
  hitTarget(i, power, ticks = 20) {
    const info = this.info(i);
    if (info.kind !== K.TARGET) return;
    this.setBlock(i, this.states.withPower(info.id, Math.max(0, Math.min(15, power))), UPDATE_ALL);
    this.scheduleTick(i, ticks);
  }
  /** Set the power level a daylight detector, sculk sensor or similar block gives off. */
  setPower(i, power) {
    const info = this.info(i);
    if (info.power < 0) return;
    this.setBlock(i, this.states.withPower(info.id, Math.max(0, Math.min(15, power))), UPDATE_ALL);
  }
  /** Place a block like a player (diodes start their tick if powered). */
  place(i, state) {
    const id = this.states.idOf(state);
    this.setBlock(i, id, UPDATE_ALL | 8);
    const info = this.states.info(id);
    if (this.isDiode(info) && this.cells[i] === id) {
      const on = info.kind === K.COMPARATOR ? this.comparatorOn(i, info) : this.diodeInput(i, info) > 0;
      if (on) this.scheduleTick(i, 1);
    }
  }
  /** Break a block like a player. */
  breakBlock(i) {
    this.destroyBlock(i);
  }
  /**
   * Bring the build to life as if every component had just been placed: refresh dust shapes,
   * repeater locks and door halves, update every component once, then run until nothing is
   * scheduled (or maxTicks pass). Returns true when the circuit came to rest.
   */
  powerOn(maxTicks = 1200) {
    const comps = [];
    for (let i = 0; i < this.cells.length; i++) {
      const k = this.info(i).kind;
      if (k === K.AIR || k === K.SOLID || k === K.FALLING || k === K.LIQUID) continue;
      if (k === K.POINTED_DRIPSTONE) continue;
      comps.push(i);
    }
    for (const i of comps) {
      const id = this.cells[i];
      const k = this.states.kind(id);
      if (k !== K.WIRE && k !== K.REPEATER && k !== K.DOOR) continue;
      const s = this.updateFromNeighbourShapes(id, i);
      if (s !== id && this.states.kind(s) !== K.AIR) {
        this.cells[i] = s;
        this.markChanged(i);
      }
    }
    for (const i of comps) {
      const info = this.info(i);
      if (info.kind === K.COMPARATOR && !this.comparatorOut.has(i))
        this.comparatorOut.set(i, info.powered ? this.comparatorOutput(i, info) : 0);
      if (info.kind === K.AIR) continue;
      this.updates = 0;
      this.neighborChanged(i, info.nameId, i);
    }
    return this.settle(maxTicks);
  }
  /** Run until idle; false if still busy after maxTicks (a clock, or a long delay line). */
  settle(maxTicks) {
    for (let t = 0; t < maxTicks; t++) {
      if (this.idle) return true;
      this.tick();
    }
    return this.idle;
  }
  /** Everything that changes while the world runs, to rewind it (test cases start alike). */
  snapshot() {
    const copyMoving = (m) => ({ ...m });
    const moving = /* @__PURE__ */ new Map();
    for (const m of [...this.moving.values(), ...this.tickers, ...this.pendingTickers])
      if (!moving.has(m)) moving.set(m, copyMoving(m));
    return {
      cells: this.cells.slice(),
      time: this.time,
      seq: this.seq,
      heap: this.blockTicks.heap.map((t) => ({ ...t })),
      fluidHeap: this.fluidTicks.heap.map((t) => ({ ...t })),
      events: this.eventQueue.slice(this.eventHead).map((e) => ({ ...e })),
      moving: [...this.moving.entries()].map(([k, m]) => [k, moving.get(m)]),
      tickers: this.tickers.map((m) => moving.get(m)),
      pending: this.pendingTickers.map((m) => moving.get(m)),
      comparatorOut: new Map(this.comparatorOut),
      inventories: copyInventories(this.inventories),
      plateEntities: new Map(this.plateEntities),
      toggles: this.toggles.map((t) => ({ ...t })),
      eventLog: this.events.length,
      falling: this.falling.map((e) => ({ ...e })),
      hoppers: [...this.hoppers].map(([k, h]) => [k, { ...h }]),
      hopperWake: this.hopperWake,
      openers: new Map(this.openers)
    };
  }
  restore(s) {
    for (let i = 0; i < this.cells.length; i++)
      if (this.cells[i] !== s.cells[i]) this.markChanged(i);
    this.cells.set(s.cells);
    this.time = s.time;
    this.seq = s.seq;
    const copies = /* @__PURE__ */ new Map();
    const copy = (m) => {
      let c = copies.get(m);
      if (!c) copies.set(m, c = { ...m });
      return c;
    };
    this.blockTicks.load(s.heap, (t) => this.tickKey(t.pos, t.type));
    this.fluidTicks.load(s.fluidHeap, (t) => this.tickKey(t.pos, t.type));
    this.eventQueue = s.events.map((e) => ({ ...e }));
    this.eventHead = 0;
    this.eventKeys.clear();
    for (const e of this.eventQueue) this.eventKeys.add(`${e.pos},${e.type},${e.b0},${e.b1}`);
    for (const k of this.moving.keys()) this.markChanged(k);
    this.moving.clear();
    for (const [k, m] of s.moving) {
      this.moving.set(k, copy(m));
      this.markChanged(k);
    }
    this.tickers = s.tickers.map(copy);
    this.pendingTickers = s.pending.map(copy);
    this.comparatorOut.clear();
    for (const [k, v] of s.comparatorOut) this.comparatorOut.set(k, v);
    this.inventories.clear();
    for (const [k, v] of copyInventories(s.inventories)) this.inventories.set(k, v);
    this.plateEntities.clear();
    for (const [k, v] of s.plateEntities) this.plateEntities.set(k, v);
    this.toggles = s.toggles.map((t) => ({ ...t }));
    this.events.length = Math.min(this.events.length, s.eventLog);
    this.falling = s.falling.map((e) => ({ ...e }));
    this.hoppers.clear();
    for (const [k, h] of s.hoppers) this.hoppers.set(k, { ...h });
    this.hopperWake = s.hopperWake;
    this.openers.clear();
    for (const [k, v] of s.openers) this.openers.set(k, v);
  }
  /**
   * The state a player placing this block would get from its neighbours: dust connections (a
   * lone dust is a cross from 1.16), a repeater's lock. Other blocks are returned unchanged.
   */
  placementState(i) {
    const info = this.info(i);
    if (info.kind === K.WIRE)
      return this.wireConnectionState(i, this.states.withSides(info.id, 1, 1, 1, 1));
    if (info.kind === K.REPEATER)
      return this.states.withBool(info.id, "locked", this.isLocked(i, info));
    return info.id;
  }
  /** Comparator output strength (its block entity), for probes. */
  comparatorOutputAt(i) {
    return this.comparatorOut.get(i) ?? 0;
  }
};
function copyInventories(m) {
  const out = /* @__PURE__ */ new Map();
  for (const [k, v] of m)
    out.set(
      k,
      v.map((s) => s ? { ...s } : null)
    );
  return out;
}
var FUEL = /^(coal|charcoal|coal_block|lava_bucket|blaze_rod|stick|bamboo|dried_kelp_block|scaffolding|bowl|crafting_table|bookshelf|chest|barrel|composter|ladder|jukebox|note_block)$|^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)_(log|wood|planks|slab|stairs|fence|fence_gate|door|trapdoor|button|pressure_plate|sign|boat|sapling)$|^stripped_.*_(log|wood)$|_wool$|_carpet$/;
function dripstoneTip(info) {
  return info.props.vertical_direction === "up" ? UP : DOWN;
}
function connectedDir(info) {
  return info.face === "floor" ? UP : info.face === "ceiling" ? DOWN : info.facing;
}
function isDot(info) {
  const s = info.sides;
  return !s[NORTH] && !s[SOUTH] && !s[EAST] && !s[WEST];
}
function isCross(info) {
  const s = info.sides;
  return !!s[NORTH] && !!s[SOUTH] && !!s[EAST] && !!s[WEST];
}
var PistonStructure = class {
  constructor(w, piston, pistonDir, extending) {
    this.w = w;
    this.piston = piston;
    this.pistonDir = pistonDir;
    this.extending = extending;
    this.pushDir = extending ? pistonDir : OPPOSITE2[pistonDir];
    this.start = w.rel(piston, pistonDir, extending ? 1 : 2);
  }
  w;
  piston;
  pistonDir;
  extending;
  toPush = [];
  toDestroy = [];
  pushDir;
  start;
  resolve() {
    this.toPush.length = 0;
    this.toDestroy.length = 0;
    const w = this.w;
    const info = w.info(this.start);
    if (!w.isPushable(this.start, this.pushDir, false, this.pistonDir)) {
      if (this.extending && info.push === PUSH.DESTROY && w.valid(this.start)) {
        this.toDestroy.push(this.start);
        return true;
      }
      return false;
    }
    if (!this.addBlockLine(this.start, this.pushDir)) return false;
    for (let k = 0; k < this.toPush.length; k++) {
      const p = this.toPush[k];
      if (isStickyBlock(w.info(p)) && !this.addBranchingBlocks(p)) return false;
    }
    return true;
  }
  addBlockLine(from, dir) {
    const w = this.w;
    let info = w.info(from);
    if (info.kind === K.AIR) return true;
    if (!w.isPushable(from, this.pushDir, false, dir)) return true;
    if (from === this.piston) return true;
    if (this.toPush.includes(from)) return true;
    let i = 1;
    if (i + this.toPush.length > 12) return false;
    const back = OPPOSITE2[this.pushDir];
    while (isStickyBlock(info)) {
      const p = w.rel(from, back, i);
      const prev = info;
      info = w.info(p);
      if (info.kind === K.AIR || !canStickBlocks(prev, info) || !w.isPushable(p, this.pushDir, false, back) || p === this.piston)
        break;
      if (++i + this.toPush.length > 12) return false;
    }
    let j = 0;
    for (let k = i - 1; k >= 0; k--) {
      this.toPush.push(w.rel(from, back, k));
      j++;
    }
    for (let k = 1; ; k++) {
      const p = w.rel(from, this.pushDir, k);
      const l = this.toPush.indexOf(p);
      if (l > -1) {
        this.reorder(j, l);
        for (let m = 0; m <= l + j; m++) {
          const q = this.toPush[m];
          if (isStickyBlock(w.info(q)) && !this.addBranchingBlocks(q)) return false;
        }
        return true;
      }
      info = w.info(p);
      if (info.kind === K.AIR) return true;
      if (!w.isPushable(p, this.pushDir, true, this.pushDir) || p === this.piston) return false;
      if (info.push === PUSH.DESTROY) {
        this.toDestroy.push(p);
        return true;
      }
      if (this.toPush.length >= 12) return false;
      this.toPush.push(p);
      j++;
    }
  }
  reorder(i, j) {
    const a = this.toPush.slice(0, j);
    const b = this.toPush.slice(this.toPush.length - i);
    const c = this.toPush.slice(j, this.toPush.length - i);
    this.toPush.length = 0;
    this.toPush.push(...a, ...b, ...c);
  }
  addBranchingBlocks(from) {
    const w = this.w;
    const info = w.info(from);
    for (const d of ALL) {
      if (axisOf(d) === axisOf(this.pushDir)) continue;
      const p = w.rel(from, d);
      if (!canStickBlocks(w.info(p), info) || this.addBlockLine(p, d)) continue;
      return false;
    }
    return true;
  }
};
function isStickyBlock(info) {
  return info.name === "slime_block" || info.name === "honey_block";
}
function canStickBlocks(a, b) {
  if (a.name === "honey_block" && b.name === "slime_block") return false;
  if (a.name === "slime_block" && b.name === "honey_block") return false;
  return isStickyBlock(a) || isStickyBlock(b);
}

// packages/redstone/src/expr.ts
var BINARY = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6,
  "!=": 6,
  "<": 7,
  "<=": 7,
  ">": 7,
  ">=": 7,
  "<<": 8,
  ">>": 8,
  "+": 9,
  "-": 9,
  "*": 10,
  "/": 10,
  "%": 10,
  "**": 11
};
var FUNCS = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  abs: (a = 0) => Math.abs(a),
  floor: (a = 0) => Math.floor(a),
  bit: (x = 0, i = 0) => Math.floor(x / 2 ** i) % 2 === 0 ? 0 : 1
};
var TOKEN = /\s*(\d+(?:\.\d+)?|0x[0-9a-fA-F]+|0b[01]+|[A-Za-z_][\w]*|\*\*|<<|>>|<=|>=|==|!=|&&|\|\||[-+*/%&|^~!<>?:(),])/y;
function tokenize(src) {
  const out = [];
  TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(src);
    if (!m) throw new Error(`Unexpected "${src.slice(pos).trim().slice(0, 12)}" in "${src}".`);
    out.push(m[1]);
    pos = TOKEN.lastIndex;
  }
  return out;
}
var Expr = class {
  constructor(source) {
    this.source = source;
    const tokens = tokenize(source);
    let k = 0;
    const names = /* @__PURE__ */ new Set();
    const peek = () => tokens[k];
    const next = () => tokens[k++];
    const expect = (t) => {
      if (next() !== t) throw new Error(`Expected "${t}" in "${source}".`);
    };
    const primary = () => {
      const tok = next();
      if (tok === void 0) throw new Error(`"${source}" ends too early.`);
      if (tok === "(") {
        const e = ternary();
        expect(")");
        return e;
      }
      if (tok === "-" || tok === "+" || tok === "!" || tok === "~")
        return { t: "un", op: tok, a: unary() };
      if (/^0x/.test(tok)) return { t: "num", v: Number.parseInt(tok.slice(2), 16) };
      if (/^0b/.test(tok)) return { t: "num", v: Number.parseInt(tok.slice(2), 2) };
      if (/^\d/.test(tok)) return { t: "num", v: Number(tok) };
      if (tok === "true" || tok === "false") return { t: "num", v: tok === "true" ? 1 : 0 };
      if (/^[A-Za-z_]/.test(tok)) {
        if (peek() === "(") {
          if (!FUNCS[tok]) throw new Error(`Unknown function ${tok}() in "${source}".`);
          next();
          const args = [];
          if (peek() !== ")") {
            for (; ; ) {
              args.push(ternary());
              if (peek() === ",") next();
              else break;
            }
          }
          expect(")");
          return { t: "call", f: tok, args };
        }
        names.add(tok);
        return { t: "name", v: tok };
      }
      throw new Error(`Unexpected "${tok}" in "${source}".`);
    };
    const unary = () => primary();
    const binary = (minPrec) => {
      let left = unary();
      for (; ; ) {
        const op = peek();
        const prec = op !== void 0 ? BINARY[op] : void 0;
        if (prec === void 0 || prec < minPrec) return left;
        next();
        const right = binary(op === "**" ? prec : prec + 1);
        left = { t: "bin", op, a: left, b: right };
      }
    };
    const ternary = () => {
      const c = binary(1);
      if (peek() !== "?") return c;
      next();
      const a = ternary();
      expect(":");
      return { t: "if", c, a, b: ternary() };
    };
    this.node = ternary();
    if (k !== tokens.length) throw new Error(`Unexpected "${tokens[k]}" in "${source}".`);
    this.names = names;
  }
  source;
  node;
  names;
  eval(vars) {
    const ev = (n) => {
      switch (n.t) {
        case "num":
          return n.v;
        case "name": {
          const v = vars(n.v);
          if (v === void 0) throw new Error(`Unknown name "${n.v}" in "${this.source}".`);
          return v;
        }
        case "un": {
          const a = ev(n.a);
          return n.op === "-" ? -a : n.op === "!" ? a ? 0 : 1 : n.op === "~" ? -Math.trunc(a) - 1 : a;
        }
        case "if":
          return ev(n.c) ? ev(n.a) : ev(n.b);
        case "call":
          return FUNCS[n.f](...n.args.map(ev));
        case "bin": {
          if (n.op === "&&") return ev(n.a) && ev(n.b) ? 1 : 0;
          if (n.op === "||") return ev(n.a) || ev(n.b) ? 1 : 0;
          const a = ev(n.a);
          const b = ev(n.b);
          switch (n.op) {
            case "+":
              return a + b;
            case "-":
              return a - b;
            case "*":
              return a * b;
            case "/":
              return b === 0 ? 0 : Math.trunc(a / b);
            case "%":
              return b === 0 ? 0 : a % b;
            case "**":
              return a ** b;
            case "&":
              return Number(BigInt.asIntN(64, BigInt(Math.trunc(a)) & BigInt(Math.trunc(b))));
            case "|":
              return Number(BigInt.asIntN(64, BigInt(Math.trunc(a)) | BigInt(Math.trunc(b))));
            case "^":
              return Number(BigInt.asIntN(64, BigInt(Math.trunc(a)) ^ BigInt(Math.trunc(b))));
            case "<<":
              return Math.trunc(a) * 2 ** Math.trunc(b);
            case ">>":
              return Math.floor(Math.trunc(a) / 2 ** Math.trunc(b));
            case "==":
              return a === b ? 1 : 0;
            case "!=":
              return a !== b ? 1 : 0;
            case "<":
              return a < b ? 1 : 0;
            case "<=":
              return a <= b ? 1 : 0;
            case ">":
              return a > b ? 1 : 0;
            case ">=":
              return a >= b ? 1 : 0;
          }
          return 0;
        }
      }
    };
    return ev(this.node);
  }
};

// packages/redstone/src/circuit.ts
var INPUT_KINDS = /* @__PURE__ */ new Set([
  K.LEVER,
  K.BUTTON,
  K.PLATE,
  K.WEIGHTED_PLATE,
  K.TARGET,
  K.DAYLIGHT,
  K.SCULK_SENSOR,
  K.TRAPPED_CHEST,
  K.LIGHTNING_ROD
]);
var NOTABLE = /* @__PURE__ */ new Set(["burnout", "break", "suppressed", "left-area", "tnt", "land"]);
var Circuit = class {
  constructor(world, spec, origin) {
    this.world = world;
    this.spec = spec;
    this.origin = origin;
    const list2 = (at) => Array.isArray(at[0]) ? at : [at];
    for (const [kind, map, target] of [
      ["input", spec.inputs, this.inputs],
      ["output", spec.outputs, this.outputs]
    ]) {
      for (const [name, io] of Object.entries(map ?? {})) {
        if (!/^[A-Za-z_]\w*$/.test(name)) {
          this.errors.push(
            `${kind} "${name}": names are letters, digits and _ (like A, sum, clk_2).`
          );
          continue;
        }
        if (this.inputs.has(name) || this.outputs.has(name)) {
          this.errors.push(`"${name}" is both an input and an output.`);
          continue;
        }
        const bits = [];
        for (const p of list2(io.at)) {
          const local = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
          const i = world.index(...local);
          if (!world.valid(i)) {
            this.errors.push(`${kind} ${name} at [${p.join(", ")}] is outside the build.`);
            continue;
          }
          const info = world.info(i);
          if (kind === "input" && !io.as && !INPUT_KINDS.has(info.kind) && info.name !== "detector_rail") {
            this.errors.push(
              `input ${name} at [${p.join(", ")}] is ${info.name}: an input must be a lever, button, pressure plate, target, daylight detector, sculk sensor, trapped chest, lightning rod or detector rail \u2014 or give "as" (e.g. "redstone_block") to place a block there for 1.`
            );
          }
          bits.push({ i, original: info.state });
        }
        target.set(name, { name, bits, spec: io });
      }
    }
  }
  world;
  spec;
  origin;
  inputs = /* @__PURE__ */ new Map();
  outputs = /* @__PURE__ */ new Map();
  errors = [];
  io(name) {
    const io = this.inputs.get(name) ?? this.outputs.get(name);
    if (!io) throw new Error(`No input or output named "${name}".`);
    return io;
  }
  readBit(i, mode) {
    const w = this.world;
    const info = w.info(i);
    if (mode === "block")
      return /^minecraft:(air|cave_air|void_air)$/.test(w.displayState(i)) ? 0 : 1;
    let p;
    switch (info.kind) {
      case K.WIRE:
      case K.WEIGHTED_PLATE:
      case K.TARGET:
      case K.DAYLIGHT:
      case K.SCULK_SENSOR:
        p = Math.max(0, info.power);
        break;
      case K.COMPARATOR:
        p = info.powered ? w.comparatorOutputAt(i) : 0;
        break;
      case K.LAMP:
      case K.TORCH:
      case K.WALL_TORCH:
      case K.COPPER_BULB:
        p = info.lit ? 15 : 0;
        break;
      case K.PISTON:
        p = info.extended ? 15 : 0;
        break;
      case K.DOOR:
      case K.TRAPDOOR:
      case K.FENCE_GATE:
        p = info.open ? 15 : 0;
        break;
      case K.DISPENSER:
      case K.CRAFTER:
        p = info.triggered ? 15 : 0;
        break;
      case K.HOPPER:
        p = info.enabled ? 0 : 15;
        break;
      case K.TRAPPED_CHEST:
        p = Math.min(15, w.chestOpenersAt(i));
        break;
      case K.REPEATER:
      case K.OBSERVER:
      case K.LEVER:
      case K.BUTTON:
      case K.NOTE_BLOCK:
      case K.POWERED_RAIL:
      case K.BELL:
      case K.PLATE:
      case K.LIGHTNING_ROD:
      case K.LECTERN:
        p = info.powered ? 15 : 0;
        break;
      case K.RAIL:
        p = info.name === "detector_rail" && info.powered ? 15 : w.receivedPower(i);
        break;
      default:
        p = w.analogSignal(i, info) ?? w.receivedPower(i);
    }
    return mode === "power" ? p : p > 0 ? 1 : 0;
  }
  /** Current value: a bus reads as an integer, bit 0 first. */
  read(name) {
    const io = this.io(name);
    const mode = this.outputs.has(name) ? io.spec.read ?? "bit" : "bit";
    if (io.bits.length === 1) return this.readBit(io.bits[0].i, mode);
    let v = 0;
    io.bits.forEach((b, k) => {
      if (this.readBit(b.i, mode === "block" ? "block" : "bit")) v += 2 ** k;
    });
    return v;
  }
  values() {
    const out = {};
    for (const n of [...this.inputs.keys(), ...this.outputs.keys()]) out[n] = this.read(n);
    return out;
  }
  /** Drive an input like a player would. Between ticks, like a click. */
  set(name, value) {
    const io = this.inputs.get(name);
    if (!io) throw new Error(`No input named "${name}".`);
    const w = this.world;
    const single = io.bits.length === 1;
    io.bits.forEach((b, k) => {
      const bit2 = Math.floor(value / 2 ** k) % 2 === 1;
      const info = w.info(b.i);
      if (io.spec.as) {
        const want = bit2 ? io.spec.as : b.original;
        const cur = info.state.replace(/^minecraft:/, "");
        if (cur !== want.replace(/^minecraft:/, "") && info.state !== want) {
          if (bit2) w.place(b.i, want.includes(":") ? want : `minecraft:${want}`);
          else if (b.original === "minecraft:air") w.breakBlock(b.i);
          else w.place(b.i, b.original);
        }
        return;
      }
      switch (info.kind) {
        case K.LEVER:
          if (info.powered !== bit2) w.use(b.i);
          return;
        case K.BUTTON:
          if (bit2) w.use(b.i);
          return;
        case K.PLATE:
        case K.WEIGHTED_PLATE:
          w.setPlateEntities(b.i, single ? value : bit2 ? 1 : 0);
          return;
        case K.TARGET:
          if (bit2 || single && value > 0)
            w.hitTarget(b.i, single ? Math.min(15, value) || 15 : 15);
          return;
        case K.DAYLIGHT:
        case K.SCULK_SENSOR:
          w.setPower(b.i, single ? Math.min(15, value) : bit2 ? 15 : 0);
          return;
        case K.TRAPPED_CHEST:
          w.setChestOpeners(b.i, single ? value : bit2 ? 1 : 0);
          return;
        case K.LIGHTNING_ROD:
          if (bit2) w.activate(b.i);
          return;
        case K.RAIL:
          if (info.name === "detector_rail" && info.powered !== bit2) w.activate(b.i);
          return;
        default:
          throw new Error(`${name}: ${info.name} at bit ${k} can't be driven.`);
      }
    });
  }
  /** Press a button input (every bit). */
  press(name) {
    const io = this.inputs.get(name);
    if (!io) throw new Error(`No input named "${name}".`);
    for (const b of io.bits) {
      const info = this.world.info(b.i);
      if (info.kind !== K.BUTTON)
        throw new Error(
          `press ${name}: ${info.name} isn't a button \u2014 use {"pulse": {"${name}": ticks}}.`
        );
      this.world.use(b.i);
    }
  }
  local(p) {
    return this.world.index(p[0] - this.origin[0], p[1] - this.origin[1], p[2] - this.origin[2]);
  }
};
function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function testCases(test) {
  const entries = Object.entries(test.forAll ?? {});
  if (entries.length === 0) return [{}];
  const domains = entries.map(([name, d]) => {
    const values = Array.isArray(d) ? Array.from({ length: Math.max(0, d[1] - d[0] + 1) }, (_, k) => d[0] + k) : d.values;
    return { name, values };
  });
  const total = domains.reduce((n, d) => n * d.values.length, 1);
  const limit = test.samples ?? 256;
  const pick = (index2) => {
    const v = {};
    let rest = index2;
    for (const d of domains) {
      v[d.name] = d.values[rest % d.values.length];
      rest = Math.floor(rest / d.values.length);
    }
    return v;
  };
  if (total <= limit) return Array.from({ length: total }, (_, k) => pick(k));
  const rand = mulberry(test.seed ?? 1);
  const out = [];
  out.push(pick(0), pick(total - 1));
  while (out.length < limit) out.push(pick(Math.floor(rand() * total)));
  return out;
}
function stepName(s) {
  return Object.keys(s)[0] ?? "?";
}
function* runCase(c, test, vars, out) {
  const w = c.world;
  const t0 = w.time;
  const pulses = [];
  const traced = out.trace ? test.trace ?? [] : [];
  const last = /* @__PURE__ */ new Map();
  const sample = () => {
    for (const n of traced) {
      const v = c.read(n);
      if (last.get(n) !== v) {
        last.set(n, v);
        out.trace[n] ??= [];
        out.trace[n]?.push([w.time - t0, v]);
      }
    }
  };
  const lookup = (name) => name in vars ? vars[name] : c.inputs.has(name) || c.outputs.has(name) ? c.read(name) : void 0;
  const value = (v) => {
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number") return v;
    return expr(v).eval(lookup);
  };
  const ticks = (v) => Math.max(0, Math.floor(typeof v === "number" ? v : value(v)));
  const fail = (step, message) => ({
    ...Object.keys(vars).length ? { vars } : {},
    tick: w.time - t0,
    step,
    message
  });
  function* tick() {
    w.tick();
    for (let k = pulses.length - 1; k >= 0; k--) {
      const p = pulses[k];
      if (w.time - t0 >= p.at) {
        c.set(p.name, p.value);
        pulses.splice(k, 1);
      }
    }
    sample();
    yield w.time - t0;
  }
  const check = (spec) => {
    if (typeof spec === "string") {
      const e = expr(spec);
      return e.eval(lookup) ? null : `${spec} is false (${describe2(e.names)})`;
    }
    const wrong = [];
    for (const [name, want] of Object.entries(spec)) {
      const got = c.read(name);
      const exp = value(want);
      if (got !== exp) wrong.push(`${name} is ${got}, expected ${exp}`);
    }
    return wrong.length ? wrong.join("; ") : null;
  };
  const describe2 = (names) => [...names].map((n) => `${n}=${lookup(n) ?? "?"}`).join(", ");
  sample();
  for (let s = 0; s < test.steps.length; s++) {
    const step = test.steps[s];
    if (out.progress) out.progress.step = s;
    try {
      if ("set" in step) {
        for (const [name, v] of Object.entries(step.set)) c.set(name, value(v));
        sample();
      } else if ("pulse" in step) {
        for (const [name, n] of Object.entries(step.pulse)) {
          c.set(name, 1);
          pulses.push({ at: w.time - t0 + Math.max(1, ticks(n)), name, value: 0 });
        }
        sample();
      } else if ("press" in step) {
        for (const name of Array.isArray(step.press) ? step.press : [step.press]) c.press(name);
        sample();
      } else if ("wait" in step) {
        const n = ticks(step.wait);
        for (let k = 0; k < n; k++) yield* tick();
      } else if ("settle" in step) {
        const max = step.settle === true ? 400 : ticks(step.settle);
        let k = 0;
        while ((!w.idle || pulses.length > 0) && k < max) {
          yield* tick();
          k++;
        }
        if (!w.idle) return fail(s, `still changing after ${max} ticks (a clock never settles)`);
      } else if ("measure" in step) {
        const rises = [];
        let highTicks = 0;
        let prev = c.read(step.measure);
        const total = ticks(step.ticks);
        for (let k = 0; k < total; k++) {
          yield* tick();
          const v = c.read(step.measure);
          if (v && !prev) rises.push(k);
          if (v) highTicks++;
          prev = v;
        }
        const period = rises.length >= 2 ? (rises[rises.length - 1] - rises[0]) / (rises.length - 1) : 0;
        const high = rises.length ? highTicks / rises.length : highTicks ? total : 0;
        const m = { pulses: rises.length, period, high };
        if (out.notes.length < 40)
          out.notes.push(
            `${step.measure}: ${m.pulses} pulses in ${total} ticks` + (m.pulses >= 2 ? `, period ${round(m.period)}` : "") + (m.pulses ? `, high ${round(m.high)} ticks each` : "")
          );
        for (const [k, want] of Object.entries(step.expect ?? {})) {
          const got = m[k];
          if (Math.abs(got - want) > 0.01)
            return fail(s, `${step.measure} ${k} is ${round(got)}, expected ${want}`);
        }
      } else if ("expect" in step) {
        if (step.within !== void 0) {
          const within = ticks(step.within);
          let k = 0;
          let wrong = check(step.expect);
          while (wrong && k < within) {
            yield* tick();
            k++;
            wrong = check(step.expect);
          }
          if (wrong) return fail(s, `not within ${within} ticks: ${wrong}`);
          if (out.notes.length < 40) out.notes.push(`${label(step.expect)} after ${k} ticks`);
        } else {
          let wrong = check(step.expect);
          if (wrong) return fail(s, wrong);
          const hold = ticks(step.for ?? 0);
          for (let k = 0; k < hold; k++) {
            yield* tick();
            wrong = check(step.expect);
            if (wrong) return fail(s, `held ${k} ticks, then ${wrong}`);
          }
        }
      } else if ("log" in step) {
        const names = Array.isArray(step.log) ? step.log : [step.log];
        if (out.notes.length < 40)
          out.notes.push(`t=${w.time - t0}: ${names.map((n) => `${n}=${c.read(n)}`).join(", ")}`);
      } else if ("use" in step) {
        w.activate(c.local(step.use));
      } else if ("place" in step) {
        const b = step.place.block;
        w.place(c.local(step.place.at), b.includes(":") ? b : `minecraft:${b}`);
      } else if ("break" in step) {
        w.breakBlock(c.local(step.break));
      } else {
        return fail(s, `unknown step ${stepName(step)}`);
      }
    } catch (error) {
      return fail(s, error instanceof Error ? error.message : String(error));
    }
  }
  return null;
}
var exprCache = /* @__PURE__ */ new Map();
function expr(src) {
  let e = exprCache.get(src);
  if (!e) {
    e = new Expr(src);
    if (exprCache.size > 500) exprCache.clear();
    exprCache.set(src, e);
  }
  return e;
}
function round(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}
function label(e) {
  return typeof e === "string" ? e : Object.entries(e).map(([k, v]) => `${k}=${String(v)}`).join(", ");
}
function runTest(c, test, start, deadline = Infinity) {
  const result = {
    name: test.name,
    ok: true,
    cases: 0,
    failed: 0,
    failures: [],
    notes: [],
    events: [],
    ticks: 0
  };
  const cases = testCases(test);
  for (const vars of cases) {
    c.world.restore(start);
    const first = result.cases === 0;
    const out = first && test.trace?.length ? { notes: result.notes, trace: {} } : { notes: first ? result.notes : [] };
    const eventsBefore = c.world.events.length;
    const t0 = c.world.time;
    const gen = runCase(c, test, vars, out);
    let failure = null;
    let timedOut = false;
    try {
      let r = gen.next();
      for (let n = 1; !r.done; n++) {
        if ((n & 255) === 0 && Date.now() > deadline) {
          timedOut = true;
          break;
        }
        r = gen.next();
      }
      if (r.done) failure = r.value;
    } catch (error) {
      failure = {
        tick: c.world.time - t0,
        step: 0,
        message: `the simulation stopped: ${error instanceof Error ? error.message : String(error)}`
      };
    }
    if (timedOut) {
      result.ok = false;
      result.failed++;
      result.failures.push({
        tick: c.world.time - t0,
        step: 0,
        message: "ran out of time (the tests of one build may take 15 s): fewer cases or shorter waits"
      });
      break;
    }
    result.cases++;
    result.ticks += c.world.time - t0;
    if (first) {
      if ("trace" in out && out.trace) result.trace = out.trace;
      const o = c.origin;
      for (const e of c.world.events.slice(eventsBefore))
        if (NOTABLE.has(e.type) && result.events.length < 20)
          result.events.push({
            ...e,
            tick: e.tick - t0,
            pos: [e.pos[0] + o[0], e.pos[1] + o[1], e.pos[2] + o[2]]
          });
    }
    if (failure) {
      result.ok = false;
      result.failed++;
      if (result.failures.length < 5) result.failures.push(failure);
    }
  }
  c.world.restore(start);
  return result;
}
function runCircuit(world, spec, origin, opts = {}) {
  const started = Date.now();
  const circuit = new Circuit(world, spec, origin);
  const t0 = world.time;
  const report = {
    errors: [...circuit.errors],
    powerOn: { settled: false, ticks: 0 },
    tests: [],
    skipped: [],
    ms: 0
  };
  try {
    report.powerOn.settled = world.powerOn(spec.settleTicks ?? 1200);
  } catch (error) {
    report.errors.push(
      `Power-on stopped: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  report.powerOn.ticks = world.time - t0;
  const tests = opts.tests ?? spec.tests ?? [];
  if (report.errors.length === 0 && tests.length) {
    const start = world.snapshot();
    const deadline = started + (opts.budgetMs ?? 15e3);
    for (const t of tests) {
      if (Date.now() > deadline) {
        report.skipped.push(t.name);
        continue;
      }
      report.tests.push(runTest(circuit, t, start, deadline));
    }
    world.restore(start);
  }
  report.ms = Date.now() - started;
  return { circuit, report };
}
function fmtVars(v) {
  return v ? ` [${Object.entries(v).map(([k, n]) => `${k}=${n}`).join(", ")}]` : "";
}
function formatReport(r) {
  const lines = [];
  for (const e of r.errors) lines.push(`\u2717 ${e}`);
  lines.push(
    r.powerOn.settled ? `Power-on: the circuit rests after ${r.powerOn.ticks} ticks.` : `Power-on: still changing after ${r.powerOn.ticks} ticks \u2014 a clock, or something oscillating.`
  );
  const passed = r.tests.filter((t) => t.ok).length;
  if (r.tests.length) lines.push(`Tests: ${passed}/${r.tests.length} passed (${r.ms} ms).`);
  for (const t of r.tests) {
    const cases = t.cases > 1 ? ` (${t.cases - t.failed}/${t.cases} cases)` : "";
    lines.push(`${t.ok ? "\u2713" : "\u2717"} ${t.name}${cases}`);
    for (const f of t.failures)
      lines.push(`    step ${f.step + 1}, t=${f.tick}${fmtVars(f.vars)}: ${f.message}`);
    if (t.failed > t.failures.length)
      lines.push(`    \u2026and ${t.failed - t.failures.length} more failing cases`);
    for (const n of t.notes.slice(0, 12)) lines.push(`    \xB7 ${n}`);
    for (const [name, changes] of Object.entries(t.trace ?? {}))
      lines.push(`    ~ ${name}: ${changes.map(([tick, v]) => `${v}@${tick}`).join(" ")}`);
    for (const e of t.events.slice(0, 6))
      lines.push(
        `    ! ${e.type} at [${e.pos.join(", ")}] t=${e.tick}${e.detail ? ` (${e.detail})` : ""}`
      );
  }
  if (r.skipped.length) lines.push(`Not run (time budget): ${r.skipped.join(", ")}`);
  return lines.join("\n");
}

// packages/block-compiler/src/redstone.ts
function worldFor(volume, catalog, opts = {}) {
  return new World({
    version: catalog.version.id,
    size: [volume.sizeX, volume.sizeY, volume.sizeZ],
    palette: volume.palette,
    data: volume.data,
    isFullCube: (n) => catalog.isFullCube(n),
    defaults: {
      piston_head: catalog.defaultProps("piston_head"),
      moving_piston: catalog.defaultProps("moving_piston")
    },
    margin: opts.margin ?? 6,
    ...opts.offset ? { offset: opts.offset } : {},
    blockEntities: volume.blockEntities
  });
}
function applyRedstoneShapes(volume, entries, catalog) {
  const flagged = new Uint8Array(volume.palette.length);
  let any = false;
  entries.forEach((e, id) => {
    if (e.flags & FLAG_REDSTONE && id < flagged.length) {
      flagged[id] = 1;
      any = true;
    }
  });
  if (!any) return;
  const world = worldFor(volume, catalog, { margin: 0 });
  const { sizeX, sizeY, sizeZ } = volume;
  const data = volume.data;
  const updates = [];
  let i = 0;
  for (let y = 0; y < sizeY; y++)
    for (let z3 = 0; z3 < sizeZ; z3++)
      for (let x = 0; x < sizeX; x++, i++) {
        if (!flagged[data[i]]) continue;
        const id = world.placementState(world.index(x, y, z3));
        updates.push([i, world.states.info(id).state]);
      }
  for (const [k, state] of updates) data[k] = volume.idFor(state);
}
function runBuildCircuit(volume, circuit, catalog) {
  const world = worldFor(volume, catalog);
  const { report } = runCircuit(world, circuit, volume.origin);
  if (!report.powerOn.settled) return report;
  const { sizeX, sizeY, sizeZ } = volume;
  let i = 0;
  const comparators = /* @__PURE__ */ new Map();
  const containers = /* @__PURE__ */ new Map();
  const replaced = /* @__PURE__ */ new Set();
  for (let y = 0; y < sizeY; y++)
    for (let z3 = 0; z3 < sizeZ; z3++)
      for (let x = 0; x < sizeX; x++, i++) {
        const w = world.index(x, y, z3);
        const state = world.displayState(w);
        const before = volume.palette[volume.data[i]];
        const key = `${x},${y},${z3}`;
        if (state !== before) {
          volume.data[i] = volume.idFor(state);
          if (state.replace(/\[.*$/, "") !== before.replace(/\[.*$/, "")) replaced.add(key);
        }
        const info = world.info(w);
        if (info.kind === K.COMPARATOR) comparators.set(key, world.comparatorOutputAt(w));
        if (info.blockEntity) containers.set(key, w);
      }
  for (let k = volume.blockEntities.length - 1; k >= 0; k--) {
    const be = volume.blockEntities[k];
    const key = be.pos.join(",");
    if (replaced.has(key)) {
      volume.blockEntities.splice(k, 1);
      continue;
    }
    const w = containers.get(key);
    if (w === void 0) continue;
    containers.delete(key);
    const inv = world.inventoryAt(w);
    if (!inv && !Array.isArray(be.data.Items)) continue;
    const { Items, ...rest } = be.data;
    be.data = inv ? { ...rest, Items: itemsToNbt(inv, Items) } : rest;
  }
  for (const [key, w] of containers) {
    const inv = world.inventoryAt(w);
    if (!inv) continue;
    const pos = key.split(",").map(Number);
    volume.blockEntities.push({
      id: `minecraft:${world.info(w).name}`,
      pos,
      data: { Items: itemsToNbt(inv) }
    });
  }
  for (const be of volume.blockEntities) {
    const key = be.pos.join(",");
    const out = comparators.get(key);
    if (out === void 0) continue;
    be.data = { ...be.data, OutputSignal: out };
    comparators.delete(key);
  }
  for (const [key, out] of comparators) {
    if (out === 0) continue;
    const pos = key.split(",").map(Number);
    volume.blockEntities.push({ id: "minecraft:comparator", pos, data: { OutputSignal: out } });
  }
  return report;
}

// packages/block-compiler/src/noise.ts
function hash3(x, y, z3, seed) {
  let h = (seed | 0) ^ 2654435769;
  h = Math.imul(h ^ (x | 0), 2246822507);
  h = Math.imul(h ^ (y | 0), 3266489909);
  h = Math.imul(h ^ (z3 | 0), 668265263);
  h ^= h >>> 15;
  h = Math.imul(h, 739982445);
  h ^= h >>> 12;
  h = Math.imul(h, 695872825);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
function makeRng(seed) {
  let a = seed >>> 0 || 1831565813;
  return () => {
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
var GRAD3 = [
  [1, 1, 0],
  [-1, 1, 0],
  [1, -1, 0],
  [-1, -1, 0],
  [1, 0, 1],
  [-1, 0, 1],
  [1, 0, -1],
  [-1, 0, -1],
  [0, 1, 1],
  [0, -1, 1],
  [0, 1, -1],
  [0, -1, -1]
];
var Perlin = class {
  perm = new Uint8Array(512);
  constructor(seed) {
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    const rnd = makeRng(seed);
    for (let i = 255; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = p[i];
      p[i] = p[j];
      p[j] = t;
    }
    for (let i = 0; i < 512; i++) this.perm[i] = p[i & 255];
  }
  noise(x, y, z3) {
    const X = Math.floor(x) & 255;
    const Y = Math.floor(y) & 255;
    const Z = Math.floor(z3) & 255;
    x -= Math.floor(x);
    y -= Math.floor(y);
    z3 -= Math.floor(z3);
    const u = fade(x);
    const v = fade(y);
    const w = fade(z3);
    const P = this.perm;
    const A = P[X] + Y;
    const AA = P[A] + Z;
    const AB = P[A + 1] + Z;
    const B = P[X + 1] + Y;
    const BA = P[B] + Z;
    const BB = P[B + 1] + Z;
    return lerp(
      w,
      lerp(
        v,
        lerp(u, grad(P[AA], x, y, z3), grad(P[BA], x - 1, y, z3)),
        lerp(u, grad(P[AB], x, y - 1, z3), grad(P[BB], x - 1, y - 1, z3))
      ),
      lerp(
        v,
        lerp(
          u,
          grad(P[AA + 1], x, y, z3 - 1),
          grad(P[BA + 1], x - 1, y, z3 - 1)
        ),
        lerp(
          u,
          grad(P[AB + 1], x, y - 1, z3 - 1),
          grad(P[BB + 1], x - 1, y - 1, z3 - 1)
        )
      )
    ) * 1.1;
  }
  /** Fractal sum of octaves, roughly in [-1, 1]. */
  fbm(x, y, z3, octaves = 4) {
    let amp = 1;
    let freq = 1;
    let sum = 0;
    let norm = 0;
    for (let o = 0; o < octaves; o++) {
      sum += amp * this.noise(x * freq, y * freq, z3 * freq);
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return sum / norm;
  }
};
function fade(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}
function lerp(t, a, b) {
  return a + t * (b - a);
}
function grad(hash, x, y, z3) {
  const g = GRAD3[hash % 12];
  return g[0] * x + g[1] * y + g[2] * z3;
}
var UniformNoise = class {
  perlin;
  cdf;
  constructor(seed) {
    this.perlin = new Perlin(seed);
    const samples = new Float32Array(4096);
    const rnd = makeRng(seed ^ 5369127);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = this.perlin.fbm(rnd() * 256, rnd() * 256, rnd() * 256, 3);
    }
    samples.sort();
    this.cdf = samples;
  }
  at(x, y, z3, scale) {
    const v = this.perlin.fbm(x / scale, y / scale, z3 / scale, 3);
    let lo = 0;
    let hi = this.cdf.length;
    while (lo < hi) {
      const mid = lo + hi >> 1;
      if (this.cdf[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(0.999999, lo / this.cdf.length);
  }
};

// packages/block-compiler/src/resolver.ts
var SKIP = { id: -2 };
var REF_RE = /^\s*([^[\]]+?)\s*(?:\[([^\]]*)\])?\s*$/;
function splitRef(ref) {
  const m = REF_RE.exec(ref);
  if (!m) return null;
  const props = {};
  for (const pair of (m[2] ?? "").split(",")) {
    const p = pair.trim();
    if (!p) continue;
    const eq = p.indexOf("=");
    if (eq <= 0) return null;
    props[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).trim().toLowerCase();
  }
  return { key: m[1].trim(), props };
}
function propsString(props) {
  const keys = Object.keys(props);
  if (keys.length === 0) return "";
  return `[${keys.map((k) => `${k}=${props[k]}`).join(",")}]`;
}
var BlockResolver = class {
  constructor(catalog, palette, specPalette, seed) {
    this.catalog = catalog;
    this.palette = palette;
    this.specPalette = specPalette;
    this.seed = seed;
  }
  catalog;
  palette;
  specPalette;
  seed;
  cache = /* @__PURE__ */ new Map();
  noise = /* @__PURE__ */ new Map();
  errors = [];
  notes = /* @__PURE__ */ new Set();
  source(ref, where, soft) {
    const key = soft ? `${ref}|${JSON.stringify(soft)}` : ref;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const src = this.resolve(ref, {}, soft ?? {}, where, 0);
    this.cache.set(key, src);
    return src;
  }
  /** Every concrete block name a reference can produce (for masks and replace targets). */
  namesOf(ref, where, depth = 0) {
    const parts2 = splitRef(ref);
    if (!parts2) {
      this.fail(where, `"${ref}" is not a valid block reference.`);
      return { names: [], states: [] };
    }
    const entry = this.lookup(parts2.key);
    if (entry !== void 0 && depth < 8) {
      const refs = typeof entry === "string" ? [entry] : "mix" in entry ? Object.keys(entry.mix) : entry.gradient.blocks;
      const out = { names: [], states: [] };
      for (const r2 of refs) {
        const sub = this.namesOf(r2, where, depth + 1);
        out.names.push(...sub.names);
        out.states.push(...sub.states);
      }
      return out;
    }
    const name = parts2.key.replace(/^minecraft:/, "").toLowerCase();
    const resolved2 = this.catalog.resolveName(name);
    if (!resolved2) {
      const r2 = this.catalog.normalize(name);
      this.fail(where, r2.ok ? `Unknown block "${name}".` : r2.error);
      return { names: [], states: [] };
    }
    if (Object.keys(parts2.props).length === 0) return { names: [resolved2], states: [] };
    const r = this.catalog.normalize(`${resolved2}${propsString(parts2.props)}`);
    if (!r.ok) {
      this.fail(where, r.error);
      return { names: [], states: [] };
    }
    return { names: [], states: [r.state] };
  }
  /** Palette entry for a key; "minecraft:…" always means the block itself. */
  lookup(key) {
    if (key.includes(":")) return void 0;
    return this.specPalette[key] ?? this.specPalette[key.toLowerCase()];
  }
  fail(where, message) {
    const line2 = where ? `${where}: ${message}` : message;
    if (!this.errors.includes(line2)) this.errors.push(line2);
  }
  noiseFor(seed) {
    let n = this.noise.get(seed);
    if (!n) {
      n = new UniformNoise(seed);
      this.noise.set(seed, n);
    }
    return n;
  }
  resolve(ref, strict, soft, where, depth) {
    if (depth > 8) {
      this.fail(where, `palette reference "${ref}" is circular or too deeply nested.`);
      return SKIP;
    }
    const parts2 = splitRef(ref);
    if (!parts2) {
      this.fail(
        where,
        `"${ref}" is not a valid block reference (expected name or name[prop=value]).`
      );
      return SKIP;
    }
    const merged = { ...parts2.props, ...strict };
    const entry = this.lookup(parts2.key);
    if (entry !== void 0) {
      const ctx = `${where}${where ? " " : ""}(palette "${parts2.key}")`;
      if (typeof entry === "string") return this.resolve(entry, merged, soft, ctx, depth + 1);
      if ("mix" in entry) return this.mix(parts2.key, entry, merged, soft, ctx, depth);
      return this.gradient(parts2.key, entry, merged, soft, ctx, depth);
    }
    return this.block(parts2.key, merged, soft, where);
  }
  block(rawName, strict, soft, where) {
    const name = rawName.replace(/^minecraft:/, "").toLowerCase();
    if (name === "air" || name === "cave_air" || name === "void_air") return { id: 0 };
    const resolvedName = this.catalog.resolveName(name) ?? name;
    const props = { ...strict };
    for (const [k, v] of Object.entries(soft)) {
      if (k in props) continue;
      if (this.catalog.propValues(resolvedName, k)?.includes(v)) props[k] = v;
    }
    if (resolvedName.endsWith("_leaves") && !("persistent" in props)) {
      if (this.catalog.propValues(resolvedName, "persistent")) props.persistent = "true";
    }
    const r = this.catalog.normalize(`${name}${propsString(props)}`);
    if (!r.ok) {
      this.fail(where, r.error);
      return SKIP;
    }
    if (r.renamedFrom) {
      this.notes.add(
        `"${r.renamedFrom}" is called "${r.name}" in ${this.catalog.version.id}; used that.`
      );
    }
    const id = this.palette.add(r.name, r.props, Object.keys(strict));
    return { id };
  }
  mix(key, entry, strict, soft, where, depth) {
    const members = Object.entries(entry.mix).map(([r, w]) => ({
      src: this.resolve(r, strict, soft, where, depth + 1),
      w
    }));
    const total = members.reduce((s, m) => s + m.w, 0);
    const cumulative = [];
    let acc = 0;
    for (const m of members) {
      acc += m.w / total;
      cumulative.push(acc);
    }
    const sources = members.map((m) => m.src);
    const seed = (entry.seed ?? this.seed) ^ hashString(key);
    const scale = entry.scale ?? 1;
    const noise = scale > 1 ? this.noiseFor(seed) : null;
    return {
      id: -1,
      pick: (x, y, z3) => {
        const t = noise ? noise.at(x, y, z3, scale) : hash3(x, y, z3, seed);
        let i = 0;
        while (i < cumulative.length - 1 && t >= cumulative[i]) i++;
        const s = sources[i];
        return s.id >= 0 ? s.id : s.id === -1 ? s.pick(x, y, z3) : -2;
      }
    };
  }
  gradient(key, entry, strict, soft, where, depth) {
    const g = entry.gradient;
    const sources = g.blocks.map((r) => this.resolve(r, strict, soft, where, depth + 1));
    const n = sources.length;
    const span = g.to - g.from || 1;
    const jitter = g.jitter ?? 0.35;
    const seed = this.seed ^ hashString(key);
    return {
      id: -1,
      pick: (x, y, z3) => {
        const c = g.axis === "x" ? x : g.axis === "y" ? y : z3;
        let t = (c - g.from) / span;
        if (jitter > 0) t += (hash3(x, y, z3, seed) - 0.5) * 2 * jitter / n;
        const i = Math.min(n - 1, Math.max(0, Math.floor(t * n)));
        const s = sources[i];
        return s.id >= 0 ? s.id : s.id === -1 ? s.pick(x, y, z3) : -2;
      }
    };
  }
};

// packages/block-compiler/src/SparseVolume.ts
var CHUNK_BITS = 4;
var CHUNK = 1 << CHUNK_BITS;
var MASK = CHUNK - 1;
var OFFSET = 2048;
var COORD_LIMIT = 3e4;
var MAX_CHUNKS = 25e3;
var CompileLimitError = class extends Error {
};
function chunkKey(cx, cy, cz) {
  return ((cx + OFFSET) * 4096 + (cy + OFFSET)) * 4096 + (cz + OFFSET);
}
var SparseVolume = class {
  chunks = /* @__PURE__ */ new Map();
  writes = 0;
  /** Lowest and highest chunk layer allocated so far (for top-down column scans). */
  minChunkY = Infinity;
  maxChunkY = -Infinity;
  last = null;
  lastKey = -1;
  chunkAt(x, y, z3, create) {
    const cx = x >> CHUNK_BITS;
    const cy = y >> CHUNK_BITS;
    const cz = z3 >> CHUNK_BITS;
    const key = chunkKey(cx, cy, cz);
    if (key === this.lastKey) return this.last;
    let chunk = this.chunks.get(key) ?? null;
    if (!chunk && create) {
      if (this.chunks.size >= MAX_CHUNKS) {
        throw new CompileLimitError(
          `The build is too large (over ${MAX_CHUNKS} chunks of 16\xB3 \u2248 100 million blocks of space). Check coordinates for a typo, or split it into several builds.`
        );
      }
      chunk = {
        cx,
        cy,
        cz,
        ids: new Uint16Array(CHUNK * CHUNK * CHUNK),
        prov: new Uint16Array(CHUNK * CHUNK * CHUNK)
      };
      this.chunks.set(key, chunk);
      if (cy < this.minChunkY) this.minChunkY = cy;
      if (cy > this.maxChunkY) this.maxChunkY = cy;
    }
    if (chunk) {
      this.last = chunk;
      this.lastKey = key;
    }
    return chunk;
  }
  static inRange(x, y, z3) {
    return x > -COORD_LIMIT && x < COORD_LIMIT && y > -COORD_LIMIT && y < COORD_LIMIT && z3 > -COORD_LIMIT && z3 < COORD_LIMIT;
  }
  get(x, y, z3) {
    const c = this.chunkAt(x, y, z3, false);
    if (!c) return 0;
    return c.ids[(y & MASK) << 8 | (z3 & MASK) << 4 | x & MASK];
  }
  getProv(x, y, z3) {
    const c = this.chunkAt(x, y, z3, false);
    if (!c) return 0;
    return c.prov[(y & MASK) << 8 | (z3 & MASK) << 4 | x & MASK];
  }
  set(x, y, z3, id, prov) {
    const c = this.chunkAt(x, y, z3, id !== 0);
    if (!c) return;
    const i = (y & MASK) << 8 | (z3 & MASK) << 4 | x & MASK;
    c.ids[i] = id;
    c.prov[i] = prov;
    this.writes++;
  }
  /** Visit every non-air cell. */
  forEach(cb) {
    for (const c of this.chunks.values()) {
      const bx = c.cx << CHUNK_BITS;
      const by = c.cy << CHUNK_BITS;
      const bz = c.cz << CHUNK_BITS;
      for (let i = 0; i < c.ids.length; i++) {
        const id = c.ids[i];
        if (id === 0) continue;
        cb(bx + (i & MASK), by + (i >> 8), bz + (i >> 4 & MASK), id, c.prov[i]);
      }
    }
  }
  /** Bounds of non-air cells, or null when empty. */
  bounds() {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const c of this.chunks.values()) {
      const bx = c.cx << CHUNK_BITS;
      const by = c.cy << CHUNK_BITS;
      const bz = c.cz << CHUNK_BITS;
      if (bx >= minX && bx + MASK <= maxX && by >= minY && by + MASK <= maxY && bz >= minZ && bz + MASK <= maxZ) {
        continue;
      }
      for (let i = 0; i < c.ids.length; i++) {
        if (c.ids[i] === 0) continue;
        const x = bx + (i & MASK);
        const y = by + (i >> 8);
        const z3 = bz + (i >> 4 & MASK);
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z3 < minZ) minZ = z3;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z3 > maxZ) maxZ = z3;
      }
    }
    if (minX === Infinity) return null;
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  }
};

// packages/block-compiler/src/context.ts
var CompileContext = class {
  constructor(spec, catalog, volume, palette, resolver, scriptRunner, paletteDefs, components) {
    this.spec = spec;
    this.catalog = catalog;
    this.volume = volume;
    this.palette = palette;
    this.resolver = resolver;
    this.scriptRunner = scriptRunner;
    this.paletteDefs = paletteDefs;
    this.components = components;
    this.seed = spec.seed ?? hashString(spec.name) % 1e5;
  }
  spec;
  catalog;
  volume;
  palette;
  resolver;
  scriptRunner;
  paletteDefs;
  components;
  transform = Transform.IDENTITY;
  mask = null;
  prov = 0;
  where = "";
  provTable = [""];
  warnings = /* @__PURE__ */ new Set();
  blockEntities = /* @__PURE__ */ new Map();
  seed;
  /** Provenance ids of operations that shape the ground (terrain, flatten). */
  groundProvs = /* @__PURE__ */ new Set();
  /** Spec bounds of the site the build stands on, when there is one. */
  siteBounds = null;
  /** Block entities of the site (kept while the block they belong to stays). */
  siteEntities = /* @__PURE__ */ new Map();
  outOfRange = 0;
  classes = [];
  columnCache = /* @__PURE__ */ new Map();
  error(message) {
    this.resolver.errors.push(this.where ? `${this.where}: ${message}` : message);
  }
  warn(message) {
    this.warnings.add(this.where ? `${this.where}: ${message}` : message);
  }
  source(ref, soft) {
    if (!ref) return SKIP;
    return this.resolver.source(ref, this.where, soft);
  }
  /** Make a provenance entry for the current operation path. */
  enterProv(label2) {
    if (this.provTable.length >= 65535) return 65535;
    this.provTable.push(label2);
    this.prov = this.provTable.length - 1;
    return this.prov;
  }
  toWorld(x, y, z3) {
    const t = this.transform;
    return [t.a * x + t.b * z3 + t.tx, y + t.ty, t.c * x + t.d * z3 + t.tz];
  }
  /** Read the block id at a local position. */
  get(x, y, z3) {
    const t = this.transform;
    return this.volume.get(t.a * x + t.b * z3 + t.tx, y + t.ty, t.c * x + t.d * z3 + t.tz);
  }
  put(x, y, z3, src) {
    const t = this.transform;
    const wx = t.a * x + t.b * z3 + t.tx;
    const wy = y + t.ty;
    const wz = t.c * x + t.d * z3 + t.tz;
    const id = src.id >= 0 ? src.id : src.id === -1 ? src.pick(wx, wy, wz) : -2;
    if (id < 0) return;
    this.putWorld(wx, wy, wz, id === 0 ? 0 : this.palette.transform(id, t));
  }
  /** Write an already-transformed palette id at a world position (honours the mask). */
  putWorld(wx, wy, wz, id) {
    if (!SparseVolume.inRange(wx, wy, wz)) {
      this.outOfRange++;
      return;
    }
    const mask2 = this.mask;
    if (mask2) {
      const existing = this.volume.get(wx, wy, wz);
      if (mask2.kind === "air") {
        if (existing !== 0) return;
      } else if (mask2.kind === "solid") {
        if (existing === 0) return;
      } else {
        if (existing === 0) return;
        const e = this.palette.get(existing);
        if (!mask2.names?.has(e.name) && !mask2.states?.has(e.state)) return;
      }
    }
    this.volume.set(wx, wy, wz, id, this.prov);
  }
  /** Write a block source at a world position (no transform; honours the mask). */
  putWorldSource(wx, wy, wz, src) {
    const id = src.id >= 0 ? src.id : src.id === -1 ? src.pick(wx, wy, wz) : -2;
    if (id >= 0) this.putWorld(wx, wy, wz, id);
  }
  classOf(id) {
    let c = this.classes[id];
    if (c === void 0) {
      c = terrainClass(this.palette.get(id).name);
      this.classes[id] = c;
    }
    return c;
  }
  /** Top and bottom y worth scanning in a column. */
  scanRange() {
    if (this.siteBounds) return [this.siteBounds.max[1], this.siteBounds.min[1]];
    const v = this.volume;
    if (v.maxChunkY === -Infinity) return null;
    return [v.maxChunkY * 16 + 15, v.minChunkY * 16];
  }
  /**
   * World y of the topmost ground block of a column: the site's natural ground and what terrain
   * or flatten operations made. Buildings, trees, plants and water are not ground.
   */
  groundAt(wx, wz) {
    const key = (wx + 32768) * 65536 + (wz + 32768);
    const hit = this.columnCache.get(key);
    if (hit && hit.writes === this.volume.writes) return hit.ground;
    const range = this.scanRange();
    let ground = null;
    if (range) {
      for (let y = range[0]; y >= range[1]; y--) {
        const id = this.volume.get(wx, y, wz);
        if (id === 0 || this.classOf(id) !== "ground") continue;
        const p = this.volume.getProv(wx, y, wz);
        if (p === 0 || this.groundProvs.has(p)) {
          ground = y;
          break;
        }
      }
    }
    this.columnCache.set(key, { writes: this.volume.writes, ground });
    return ground;
  }
  /** World y of the topmost block of any kind in a column. */
  surfaceAt(wx, wz) {
    const range = this.scanRange();
    if (!range) return null;
    for (let y = range[0]; y >= range[1]; y--) if (this.volume.get(wx, y, wz) !== 0) return y;
    return null;
  }
  /** World y of the water (or lava) surface above the ground of a column, if any. */
  waterAt(wx, wz) {
    const range = this.scanRange();
    if (!range) return null;
    const ground = this.groundAt(wx, wz) ?? range[1] - 1;
    for (let y = range[0]; y > ground; y--) {
      const id = this.volume.get(wx, y, wz);
      if (id !== 0 && this.classOf(id) === "liquid") return y;
    }
    return null;
  }
  /** Run fn with an extra local transform (child -> current). */
  withTransform(local, fn) {
    const prev = this.transform;
    this.transform = prev.compose(local);
    try {
      fn();
    } finally {
      this.transform = prev;
    }
  }
  get outOfRangeWrites() {
    return this.outOfRange;
  }
  parseMask(mask2) {
    if (!mask2) return null;
    if (mask2 === "air" || mask2 === "solid") return { kind: mask2 };
    const names = /* @__PURE__ */ new Set();
    const states = /* @__PURE__ */ new Set();
    for (const ref of mask2) {
      const r = this.resolver.namesOf(ref, this.where);
      r.names.forEach((n) => names.add(n));
      r.states.forEach((s) => states.add(s));
    }
    return { kind: "list", names, states };
  }
};

// packages/block-compiler/src/ops/shapes.ts
function box(ctx, op) {
  const src = ctx.source(op.block);
  const inner = op.inner !== void 0 ? ctx.source(op.inner) : null;
  const t = op.thickness ?? 1;
  const [x0, x1] = sortPair(op.from[0], op.to[0]);
  const [y0, y1] = sortPair(op.from[1], op.to[1]);
  const [z0, z1] = sortPair(op.from[2], op.to[2]);
  const shell = op.hollow || op.walls;
  for (let y = y0; y <= y1; y++) {
    const capY = op.hollow && (y < y0 + t || y > y1 - t);
    for (let z3 = z0; z3 <= z1; z3++) {
      for (let x = x0; x <= x1; x++) {
        if (!shell) {
          ctx.put(x, y, z3, src);
          continue;
        }
        const side = x < x0 + t || x > x1 - t || z3 < z0 + t || z3 > z1 - t;
        if (side || capY) ctx.put(x, y, z3, src);
        else if (inner) ctx.put(x, y, z3, inner);
      }
    }
  }
}
function bresenham3(a, b, visit) {
  let [x, y, z3] = a;
  const [x1, y1, z1] = b;
  const dx = Math.abs(x1 - x);
  const dy = Math.abs(y1 - y);
  const dz = Math.abs(z1 - z3);
  const sx = x1 > x ? 1 : -1;
  const sy = y1 > y ? 1 : -1;
  const sz = z1 > z3 ? 1 : -1;
  const n = Math.max(dx, dy, dz);
  let ex = n / 2;
  let ey = n / 2;
  let ez = n / 2;
  for (let i = 0; i <= n; i++) {
    visit(x, y, z3);
    ex -= dx;
    ey -= dy;
    ez -= dz;
    if (ex < 0) {
      x += sx;
      ex += n;
    }
    if (ey < 0) {
      y += sy;
      ey += n;
    }
    if (ez < 0) {
      z3 += sz;
      ez += n;
    }
  }
}
function stampBall(ctx, cx, cy, cz, r, src) {
  if (r <= 0) {
    ctx.put(cx, cy, cz, src);
    return;
  }
  const reach = Math.ceil(r);
  const lim = (r + 0.5) * (r + 0.5);
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dz = -reach; dz <= reach; dz++) {
      for (let dx = -reach; dx <= reach; dx++) {
        if (dx * dx + dy * dy + dz * dz < lim) ctx.put(cx + dx, cy + dy, cz + dz, src);
      }
    }
  }
}
function line(ctx, op) {
  const pts = op.points ?? (op.from && op.to ? [op.from, op.to] : null);
  if (!pts) {
    ctx.error('line needs "from" and "to", or "points".');
    return;
  }
  const src = ctx.source(op.block);
  const r = op.radius ?? 0;
  for (let i = 0; i < pts.length - 1; i++) {
    bresenham3(
      pts[i],
      pts[i + 1],
      (x, y, z3) => stampBall(ctx, x, y, z3, r, src)
    );
  }
}
function axisIndices(axis2) {
  if (axis2 === "x") return [0, 1, 2];
  if (axis2 === "z") return [2, 0, 1];
  return [1, 0, 2];
}
function cylinderLike(ctx, center, axis2, height, radiusAt, src, hollow, thickness) {
  const [ia, iu, iv] = axisIndices(axis2);
  const ca = Math.floor(center[ia]);
  const cu = center[iu];
  const cv = center[iv];
  const p = [0, 0, 0];
  for (let h = 0; h < height; h++) {
    const [ru, rv] = radiusAt(h);
    const inside = (u, v, du, dv) => {
      if (du < 0 || dv < 0) return false;
      const a = (u - cu) / (du + 0.5);
      const b = (v - cv) / (dv + 0.5);
      return a * a + b * b < 1;
    };
    const u0 = Math.floor(cu - ru - 1);
    const u1 = Math.ceil(cu + ru + 1);
    const v0 = Math.floor(cv - rv - 1);
    const v1 = Math.ceil(cv + rv + 1);
    p[ia] = ca + h;
    for (let v = v0; v <= v1; v++) {
      for (let u = u0; u <= u1; u++) {
        if (!inside(u, v, ru, rv)) continue;
        if (hollow) {
          const edge = thickness <= 1 ? !inside(u + 1, v, ru, rv) || !inside(u - 1, v, ru, rv) || !inside(u, v + 1, ru, rv) || !inside(u, v - 1, ru, rv) : !inside(u, v, ru - thickness, rv - thickness);
          if (!edge) continue;
        }
        p[iu] = u;
        p[iv] = v;
        ctx.put(p[0], p[1], p[2], src);
      }
    }
  }
}
function cylinder(ctx, op) {
  const src = ctx.source(op.block);
  const r2 = op.radius2 ?? op.radius;
  const top = op.radiusTop;
  const n = op.height;
  cylinderLike(
    ctx,
    op.center,
    op.axis ?? "y",
    n,
    (h) => {
      if (top === void 0) return [op.radius, r2];
      const t = n <= 1 ? 0 : h / (n - 1);
      const k = (op.radius + (top - op.radius) * t) / op.radius;
      return [op.radius * k, r2 * k];
    },
    src,
    op.hollow ?? false,
    op.thickness ?? 1
  );
}
function cone(ctx, op) {
  const src = ctx.source(op.block);
  const n = op.height;
  cylinderLike(
    ctx,
    op.center,
    op.axis ?? "y",
    n,
    (h) => {
      const r = op.radius * (n - 1 - h) / Math.max(1, n - 1);
      return [r, r];
    },
    src,
    op.hollow ?? false,
    1
  );
}
function ellipsoid(ctx, center, radii, src, hollow, thickness, half) {
  const [rx, ry, rz] = radii;
  const [cx, cy, cz] = center;
  const inside = (x, y, z3, sx, sy, sz) => {
    if (sx < 0 || sy < 0 || sz < 0) return false;
    const a = (x - cx) / (sx + 0.5);
    const b = (y - cy) / (sy + 0.5);
    const c = (z3 - cz) / (sz + 0.5);
    return a * a + b * b + c * c < 1;
  };
  for (let y = Math.floor(cy - ry - 1); y <= Math.ceil(cy + ry + 1); y++) {
    if (half === "top" && y < cy) continue;
    if (half === "bottom" && y > cy) continue;
    for (let z3 = Math.floor(cz - rz - 1); z3 <= Math.ceil(cz + rz + 1); z3++) {
      if (half === "north" && z3 > cz) continue;
      if (half === "south" && z3 < cz) continue;
      for (let x = Math.floor(cx - rx - 1); x <= Math.ceil(cx + rx + 1); x++) {
        if (half === "west" && x > cx) continue;
        if (half === "east" && x < cx) continue;
        if (!inside(x, y, z3, rx, ry, rz)) continue;
        if (hollow) {
          const edge = thickness <= 1 ? !inside(x + 1, y, z3, rx, ry, rz) || !inside(x - 1, y, z3, rx, ry, rz) || !inside(x, y + 1, z3, rx, ry, rz) || !inside(x, y - 1, z3, rx, ry, rz) || !inside(x, y, z3 + 1, rx, ry, rz) || !inside(x, y, z3 - 1, rx, ry, rz) : !inside(x, y, z3, rx - thickness, ry - thickness, rz - thickness);
          if (!edge) continue;
        }
        ctx.put(x, y, z3, src);
      }
    }
  }
}
function sphere(ctx, op) {
  const radii = op.radii ?? (op.radius ? [op.radius, op.radius, op.radius] : null);
  if (!radii) {
    ctx.error('sphere needs "radius" or "radii".');
    return;
  }
  ellipsoid(
    ctx,
    op.center,
    radii,
    ctx.source(op.block),
    op.hollow ?? false,
    op.thickness ?? 1,
    op.half
  );
}
function dome(ctx, op) {
  const h = op.height ?? op.radius;
  ellipsoid(
    ctx,
    op.center,
    [op.radius, h, op.radius],
    ctx.source(op.block),
    op.hollow ?? false,
    op.thickness ?? 1,
    "top"
  );
}
function pointInPolygon(px, pz, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, zi] = pts[i];
    const [xj, zj] = pts[j];
    if (zi > pz !== zj > pz && px < (xj - xi) * (pz - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
function distToSegment(px, pz, a, b) {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * vx + (pz - a[1]) * vz) / len2));
  const dx = px - (a[0] + t * vx);
  const dz = pz - (a[1] + t * vz);
  return Math.sqrt(dx * dx + dz * dz);
}
function polygon(ctx, op) {
  const src = ctx.source(op.block);
  const pts = op.points;
  const xs = pts.map((p) => p[0]);
  const zs = pts.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  const cells = /* @__PURE__ */ new Set();
  const W = maxX - minX + 1;
  const mark = (x, z3) => {
    cells.add((z3 - minZ) * W + (x - minX));
  };
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    bresenham3([a[0], 0, a[1]], [b[0], 0, b[1]], (x, _y, z3) => mark(x, z3));
  }
  const t = op.thickness ?? 1;
  for (let z3 = minZ; z3 <= maxZ; z3++) {
    for (let x = minX; x <= maxX; x++) {
      if (!pointInPolygon(x, z3, pts)) continue;
      if (op.hollow && t > 1) {
        let d = Infinity;
        for (let i = 0; i < pts.length; i++) {
          d = Math.min(
            d,
            distToSegment(
              x,
              z3,
              pts[i],
              pts[(i + 1) % pts.length]
            )
          );
        }
        if (d < t - 0.5) mark(x, z3);
      } else if (!op.hollow) {
        mark(x, z3);
      }
    }
  }
  for (const key of cells) {
    const x = key % W + minX;
    const z3 = Math.floor(key / W) + minZ;
    for (let y = op.y; y < op.y + op.height; y++) ctx.put(x, y, z3, src);
  }
}

// packages/block-compiler/src/ops/family.ts
var REF_RE2 = /^\s*([^[\]]+?)\s*(?:\[[^\]]*\])?\s*$/;
function fullCandidates(base) {
  return [
    base,
    `${base}s`,
    // stone_brick -> stone_bricks, deepslate_tile -> deepslate_tiles
    `${base}_planks`,
    // oak -> oak_planks
    `${base}_block`,
    // quartz -> quartz_block, purpur -> purpur_block
    base.replace(/_brick$/, "_bricks")
  ];
}
function deriveName(ctx, name, kind) {
  const cat = ctx.catalog;
  const base = name.replace(/_(stairs|slab)$/, "");
  if (kind === "slab") {
    const cands = [`${base}_slab`, `${base.replace(/s$/, "")}_slab`];
    return cands.find((c) => cat.has(c));
  }
  if (kind === "stairs") {
    const cands = [
      `${base}_stairs`,
      `${base.replace(/s$/, "")}_stairs`,
      `${base.replace(/_planks$/, "")}_stairs`
    ];
    return cands.find((c) => cat.has(c));
  }
  if (base === name) return cat.has(name) ? name : void 0;
  return fullCandidates(base).find((c) => cat.has(c));
}
function deriveFamily(ctx, ref, kind, depth = 0) {
  const m = REF_RE2.exec(ref);
  if (!m || depth > 8) return void 0;
  const key = m[1].trim();
  const entry = ctx.paletteDefs[key];
  if (entry === void 0) {
    const name = key.replace(/^minecraft:/, "").toLowerCase();
    return deriveName(ctx, ctx.catalog.resolveName(name) ?? name, kind);
  }
  if (typeof entry === "string") return deriveFamily(ctx, entry, kind, depth + 1);
  const synthetic = `${key}~${kind}`;
  if (ctx.paletteDefs[synthetic]) return synthetic;
  if ("mix" in entry) {
    const mix = {};
    for (const [r, w] of Object.entries(entry.mix)) {
      const d = deriveFamily(ctx, r, kind, depth + 1);
      if (!d) return void 0;
      mix[d] = (mix[d] ?? 0) + w;
    }
    ctx.paletteDefs[synthetic] = {
      mix,
      ...entry.scale ? { scale: entry.scale } : {},
      ...entry.seed !== void 0 ? { seed: entry.seed } : {}
    };
    return synthetic;
  }
  const blocks2 = [];
  for (const r of entry.gradient.blocks) {
    const d = deriveFamily(ctx, r, kind, depth + 1);
    if (!d) return void 0;
    blocks2.push(d);
  }
  ctx.paletteDefs[synthetic] = { gradient: { ...entry.gradient, blocks: blocks2 } };
  return synthetic;
}

// packages/block-compiler/src/ops/roof.ts
var EPS = 1e-6;
function roof(ctx, op) {
  const shape = op.shape;
  const overhang = op.overhang ?? (shape === "flat" ? 0 : 1);
  if (shape === "cone") {
    coneRoof(ctx, op, overhang);
    return;
  }
  if (!op.from || !op.to) {
    ctx.error(`roof "${shape}" needs "from" and "to" (the wall footprint).`);
    return;
  }
  const [x0, x1] = sortPair(op.from[0], op.to[0]);
  const [z0, z1] = sortPair(op.from[2], op.to[2]);
  const y = op.from[1];
  const X0 = x0 - overhang;
  const X1 = x1 + overhang;
  const Z0 = z0 - overhang;
  const Z1 = z1 + overhang;
  if (shape === "flat") {
    const src = ctx.source(op.block, { type: "bottom" });
    for (let z3 = Z0; z3 <= Z1; z3++) for (let x = X0; x <= X1; x++) ctx.put(x, y, z3, src);
    if (op.eaves) {
      const trim = ctx.source(op.eaves);
      for (let z3 = Z0; z3 <= Z1; z3++) {
        for (let x = X0; x <= X1; x++) {
          if (x === X0 || x === X1 || z3 === Z0 || z3 === Z1) ctx.put(x, y + 1, z3, trim);
        }
      }
    }
    return;
  }
  const axis2 = op.axis ?? (x1 - x0 >= z1 - z0 ? "x" : "z");
  const columns = [];
  for (let z3 = Z0; z3 <= Z1; z3++) {
    for (let x = X0; x <= X1; x++) {
      const dx0 = x - X0;
      const dx1 = X1 - x;
      const dz0 = z3 - Z0;
      const dz1 = Z1 - z3;
      let d;
      let facing;
      if (shape === "gable") {
        if (axis2 === "x") {
          d = Math.min(dz0, dz1);
          facing = dz0 < dz1 ? "south" : dz0 > dz1 ? "north" : null;
        } else {
          d = Math.min(dx0, dx1);
          facing = dx0 < dx1 ? "east" : dx0 > dx1 ? "west" : null;
        }
      } else if (shape === "hip") {
        d = Math.min(dx0, dx1, dz0, dz1);
        if (d === dz0 && d !== dz1) facing = "south";
        else if (d === dz1 && d !== dz0) facing = "north";
        else if (d === dx0 && d !== dx1) facing = "east";
        else if (d === dx1 && d !== dx0) facing = "west";
        else facing = null;
      } else {
        const rise = op.rise ?? "north";
        d = rise === "north" ? dz1 : rise === "south" ? dz0 : rise === "west" ? dx1 : dx0;
        facing = rise;
      }
      columns.push({ x, z: z3, d, facing });
    }
  }
  const ridgeAxis = shape === "hip" ? x1 - x0 >= z1 - z0 ? "x" : "z" : shape === "gable" ? axis2 : op.rise === "east" || op.rise === "west" ? "z" : "x";
  buildSurface(ctx, op, columns, y, overhang, ridgeAxis);
  if (op.gable && (shape === "gable" || shape === "shed")) {
    const gable = ctx.source(op.gable);
    const along = shape === "gable" ? axis2 : op.rise === "east" || op.rise === "west" ? "z" : "x";
    const ends = along === "x" ? [x0, x1] : [z0, z1];
    const bottoms = surfaceBottoms(columns, op, y, overhang);
    for (const c of columns) {
      const atEnd = along === "x" ? ends.includes(c.x) : ends.includes(c.z);
      const inside = along === "x" ? c.z >= z0 && c.z <= z1 : c.x >= x0 && c.x <= x1;
      if (!atEnd || !inside) continue;
      const bottom = bottoms.get(`${c.x},${c.z}`) ?? y;
      for (let yy = y; yy < bottom; yy++) ctx.put(c.x, yy, c.z, gable);
    }
  }
}
function rowHeights(op, maxD) {
  const profile = op.profile ?? [op.pitch ?? 1];
  const t = [];
  let acc = 0;
  for (let d = 0; d <= maxD + 1; d++) {
    acc += profile[Math.min(d, profile.length - 1)];
    t.push(acc);
  }
  return t;
}
function surfaceBottoms(columns, op, y, overhang) {
  const maxD = columns.reduce((m, c) => Math.max(m, c.d), 0);
  const t = rowHeights(op, maxD);
  const yb = y - Math.ceil((t[overhang] ?? 1) - EPS) + 1;
  const out = /* @__PURE__ */ new Map();
  for (const c of columns) {
    const prevTop = c.d > 0 ? yb + Math.ceil(t[c.d - 1] - EPS) - 1 : yb - 1;
    const start = c.d > 0 ? yb + Math.floor(t[c.d - 1] + EPS) : yb;
    out.set(`${c.x},${c.z}`, c.facing === null ? prevTop : Math.min(start, prevTop + 1));
  }
  return out;
}
function buildSurface(ctx, op, columns, y, overhang, ridgeAxis = "x") {
  const maxD = columns.reduce((m, c) => Math.max(m, c.d), 0);
  const t = rowHeights(op, maxD);
  const yb = y - Math.ceil((t[overhang] ?? 1) - EPS) + 1;
  const topOf = (d) => yb + Math.ceil(t[d] - EPS) - 1;
  const stairs = /* @__PURE__ */ new Map();
  const stairsFor = (facing, half = "bottom") => {
    const key = `${facing}|${half}`;
    let s = stairs.get(key);
    if (!s) {
      s = ctx.source(op.block, { facing, half });
      stairs.set(key, s);
    }
    return s;
  };
  const slabRef = op.slab ?? deriveFamily(ctx, op.block, "slab") ?? op.block;
  const fullRef = op.full ?? deriveFamily(ctx, op.block, "full") ?? op.block;
  const slab = ctx.source(slabRef, { type: "bottom" });
  const full = ctx.source(fullRef);
  const fill = op.fill ? ctx.source(op.fill) : null;
  const eaves = op.eaves;
  const ridgeRef = op.ridge;
  const ridgeSoft = { type: "bottom", axis: ridgeAxis };
  for (const c of columns) {
    const prevTop = c.d > 0 ? topOf(c.d - 1) : yb - 1;
    const start = c.d > 0 ? yb + Math.floor(t[c.d - 1] + EPS) : yb;
    let bottom;
    let capTop;
    if (c.facing === null) {
      const prevT = c.d > 0 ? t[c.d - 1] : 0;
      const tc = prevT + (t[c.d] - prevT) / 2;
      const capHalf = Math.abs(tc - Math.floor(tc) - 0.5) < 0.01;
      const fullTo = capHalf ? yb + Math.floor(tc) - 1 : yb + Math.ceil(tc - EPS) - 1;
      bottom = prevTop;
      for (let yy = prevTop; yy <= fullTo; yy++) ctx.put(c.x, yy, c.z, full);
      if (capHalf) {
        capTop = yb + Math.floor(tc);
        if (ridgeRef) ctx.put(c.x, capTop, c.z, ctx.source(ridgeRef, ridgeSoft));
        else ctx.put(c.x, capTop, c.z, slab);
      } else {
        capTop = fullTo;
        if (ridgeRef) ctx.put(c.x, capTop + 1, c.z, ctx.source(ridgeRef, ridgeSoft));
      }
    } else {
      const tt = t[c.d];
      const half = Math.abs(tt - Math.floor(tt) - 0.5) < 0.01;
      bottom = Math.min(start, prevTop + 1);
      if (half) {
        const sy = yb + Math.floor(tt);
        for (let yy = start; yy < sy; yy++) ctx.put(c.x, yy, c.z, full);
        ctx.put(c.x, sy, c.z, slab);
        capTop = sy;
      } else {
        const top = topOf(c.d);
        for (let yy = start; yy < top; yy++) ctx.put(c.x, yy, c.z, full);
        ctx.put(c.x, top, c.z, stairsFor(c.facing));
        capTop = top;
      }
      if (ridgeRef && c.d === maxD) {
        ctx.put(c.x, capTop + 1, c.z, ctx.source(ridgeRef, ridgeSoft));
      }
    }
    if (fill) {
      for (let yy = y; yy < bottom; yy++) ctx.put(c.x, yy, c.z, fill);
    }
    if (eaves && c.d === 0 && c.facing) {
      ctx.put(
        c.x,
        bottom - 1,
        c.z,
        ctx.source(eaves, { facing: c.facing, half: "top", type: "top" })
      );
    }
  }
}
function coneRoof(ctx, op, overhang) {
  if (!op.center || !op.radius) {
    ctx.error(
      'roof "cone" needs "center" ([x, y, z], y = first layer above the wall) and "radius".'
    );
    return;
  }
  const [cx, y, cz] = op.center;
  const R = op.radius + overhang;
  const columns = [];
  let maxD = 0;
  for (let z3 = Math.floor(cz - R - 1); z3 <= Math.ceil(cz + R + 1); z3++) {
    for (let x = Math.floor(cx - R - 1); x <= Math.ceil(cx + R + 1); x++) {
      const dx = x - cx;
      const dz = z3 - cz;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist >= R + 0.5) continue;
      const d = Math.max(0, Math.floor(R + 0.5 - dist - EPS));
      let facing;
      if (Math.abs(dx) < 0.01 && Math.abs(dz) < 0.01) facing = null;
      else if (Math.abs(dx) >= Math.abs(dz)) facing = dx > 0 ? "west" : "east";
      else facing = dz > 0 ? "north" : "south";
      maxD = Math.max(maxD, d);
      columns.push({ x, z: z3, d, facing });
    }
  }
  for (const c of columns) if (c.d === maxD) c.facing = null;
  buildSurface(ctx, { ...op, ridge: void 0 }, columns, y, overhang);
  if (op.ridge) {
    const tip = columns.find((c) => c.facing === null);
    if (tip) {
      let top = y;
      for (let yy = y; yy < y + 512; yy++) if (ctx.get(tip.x, yy, tip.z) !== 0) top = yy;
      ctx.put(tip.x, top + 1, tip.z, ctx.source(op.ridge));
    }
  }
}

// packages/block-compiler/src/ops/detail.ts
function blocks(ctx, op) {
  const src = ctx.source(op.block);
  for (const [x, y, z3] of op.at) {
    ctx.put(x, y, z3, src);
    if (op.nbt) {
      const [wx, wy, wz] = ctx.toWorld(x, y, z3);
      ctx.blockEntities.set(`${wx},${wy},${wz}`, { x: wx, y: wy, z: wz, data: op.nbt });
    }
  }
}
function layers(ctx, op) {
  const plane = op.plane ?? "xz";
  const [ox, oy, oz] = op.origin;
  const sources = /* @__PURE__ */ new Map();
  const missing = /* @__PURE__ */ new Set();
  for (const [ch, ref] of Object.entries(op.legend)) sources.set(ch, ctx.source(ref));
  op.layers.forEach((rows, i) => {
    rows.forEach((row, j) => {
      for (let k = 0; k < row.length; k++) {
        const ch = row[k];
        const src = sources.get(ch);
        if (!src) {
          if (ch !== " " && ch !== ".") missing.add(ch);
          continue;
        }
        if (plane === "xz") ctx.put(ox + k, oy + i, oz + j, src);
        else if (plane === "xy") ctx.put(ox + k, oy + (rows.length - 1 - j), oz + i, src);
        else ctx.put(ox + i, oy + (rows.length - 1 - j), oz + k, src);
      }
    });
  });
  if (missing.size > 0) {
    ctx.error(
      `layers: character(s) ${[...missing].map((c) => `"${c}"`).join(", ")} not in legend (use " " or "." to skip).`
    );
  }
}
function replace(ctx, op) {
  const targets = Array.isArray(op.target) ? op.target : [op.target];
  const names = /* @__PURE__ */ new Set();
  const states = /* @__PURE__ */ new Set();
  for (const t of targets) {
    const r = ctx.resolver.namesOf(t, ctx.where);
    r.names.forEach((n) => names.add(n));
    r.states.forEach((s) => states.add(s));
  }
  const chance = op.chance ?? 1;
  const seed = (op.seed ?? ctx.seed) ^ 24301;
  const cache = /* @__PURE__ */ new Map();
  const visit = (wx, wy, wz, id) => {
    if (id === 0) return;
    const e = ctx.palette.get(id);
    if (!names.has(e.name) && !states.has(e.state)) return;
    if (chance < 1 && hash3(wx, wy, wz, seed) >= chance) return;
    let src = cache.get(id);
    if (!src) {
      src = ctx.source(op.block, e.props);
      cache.set(id, src);
    }
    const nid = src.id >= 0 ? src.id : src.id === -1 ? src.pick(wx, wy, wz) : -1;
    if (nid >= 0) ctx.putWorld(wx, wy, wz, nid);
  };
  if (op.from && op.to) {
    const [x0, x1] = sortPair(op.from[0], op.to[0]);
    const [y0, y1] = sortPair(op.from[1], op.to[1]);
    const [z0, z1] = sortPair(op.from[2], op.to[2]);
    for (let y = y0; y <= y1; y++) {
      for (let z3 = z0; z3 <= z1; z3++) {
        for (let x = x0; x <= x1; x++) {
          const [wx, wy, wz] = ctx.toWorld(x, y, z3);
          visit(wx, wy, wz, ctx.volume.get(wx, wy, wz));
        }
      }
    }
  } else {
    const hits = [];
    ctx.volume.forEach((x, y, z3, id) => hits.push([x, y, z3, id]));
    for (const [x, y, z3, id] of hits) visit(x, y, z3, id);
  }
}
function arch(ctx, op) {
  const [x0, x1] = sortPair(op.from[0], op.to[0]);
  const [y0, y1] = sortPair(op.from[1], op.to[1]);
  const [z0, z1] = sortPair(op.from[2], op.to[2]);
  const alongX = x1 - x0 >= z1 - z0;
  const s0 = alongX ? x0 : z0;
  const s1 = alongX ? x1 : z1;
  const d0 = alongX ? z0 : x0;
  const d1 = alongX ? z1 : x1;
  const a = (s1 - s0 + 1) / 2;
  const c = (s0 + s1) / 2;
  const style = op.style ?? "round";
  const w = op.width ?? 1;
  const rise = op.rise ?? (style === "pointed" ? a * 1.6 : style === "segmental" ? a * 0.5 : style === "flat" ? 1 : a);
  const src = ctx.source(op.block);
  const fill = op.fill ? ctx.source(op.fill) : null;
  const inside = (du, dv, A, B) => {
    if (dv < 0) return Math.abs(du) < A;
    switch (style) {
      case "flat":
        return Math.abs(du) < A && dv < B;
      case "pointed": {
        const r = (B * B + A * A) / (2 * A);
        const k = A - r;
        return (du - k) ** 2 + dv * dv < r * r && (du + k) ** 2 + dv * dv < r * r;
      }
      case "segmental": {
        const r = (A * A + B * B) / (2 * B);
        return du * du + (dv - (B - r)) ** 2 < r * r;
      }
      default:
        return (du / A) ** 2 + (dv / B) ** 2 < 1;
    }
  };
  for (let s = s0 - w; s <= s1 + w; s++) {
    const du = s - c;
    for (let y = y0; y <= y1; y++) {
      const dv = y - y0 + 0.5;
      const inOpening = inside(du, dv, a, rise);
      const inOuter = inside(du, dv, a + w, rise + w);
      let block = null;
      if (inOuter && !inOpening) block = src;
      else if (inOpening && op.cut) block = { id: 0 };
      else if (!inOuter && fill && Math.abs(du) <= a + w) block = fill;
      if (!block) continue;
      for (let d = d0; d <= d1; d++) {
        if (alongX) ctx.put(s, y, d, block);
        else ctx.put(d, y, s, block);
      }
    }
  }
}

// packages/block-compiler/src/ops/nature.ts
function terrain(ctx, op) {
  const [x0, x1] = sortPair(op.from[0], op.to[0]);
  const [z0, z1] = sortPair(op.from[2], op.to[2]);
  const y0 = op.from[1];
  const shape = op.shape ?? "hills";
  const H = op.height ?? (shape === "island" ? 3 : 4);
  const A = op.amplitude ?? (shape === "flat" ? 0 : shape === "mountain" ? 18 : 4);
  const S = op.scale ?? Math.max(12, Math.min(48, (x1 - x0 + z1 - z0) / 4));
  const seed = op.seed ?? ctx.seed;
  const perlin = new Perlin(seed);
  const surface = ctx.source(op.surface ?? "grass_block");
  const sub = ctx.source(op.subsurface ?? "dirt");
  const core = ctx.source(op.core ?? "stone");
  const depth = op.depth ?? 3;
  const cx = (x0 + x1) / 2;
  const cz = (z0 + z1) / 2;
  const rx = Math.max(1, (x1 - x0) / 2);
  const rz = Math.max(1, (z1 - z0) / 2);
  const W = x1 - x0 + 1;
  const L = z1 - z0 + 1;
  const heights = new Float32Array(W * L).fill(-Infinity);
  const bottoms = new Float32Array(W * L);
  for (let z3 = z0; z3 <= z1; z3++) {
    for (let x = x0; x <= x1; x++) {
      const nx = (x - cx) / rx;
      const nz = (z3 - cz) / rz;
      const r = Math.sqrt(nx * nx + nz * nz);
      const n = perlin.fbm(x / S, 0.5, z3 / S, 4);
      let h;
      let bottom = y0;
      if (shape === "island") {
        const edge = 1 - 0.18 * perlin.fbm(x / (S * 0.6), 7.3, z3 / (S * 0.6), 2);
        if (r > edge) continue;
        const k = 1 - r / edge;
        h = H + A * n * k + 1.5 * k;
        const depthBelow = Math.pow(k, 0.65) * Math.min(rx, rz) * 0.9 * (0.75 + 0.35 * perlin.fbm(x / 6, 3.1, z3 / 6, 2));
        bottom = y0 - depthBelow;
      } else if (shape === "mountain") {
        const ridge = 1 - Math.abs(perlin.fbm(x / (S * 0.7), 1.7, z3 / (S * 0.7), 4));
        h = H + A * Math.max(0, 1 - r) ** 1.4 * (0.55 + 0.6 * ridge) + 2 * n;
      } else if (shape === "plateau") {
        const raw = H + A * (0.5 + n);
        h = Math.round(raw / 3) * 3 + (raw % 3 > 2.5 ? 1 : 0);
      } else if (shape === "flat") {
        h = H;
      } else {
        h = H + A * n;
      }
      if (op.edgeFalloff && shape !== "island") {
        const ex = Math.min(x - x0, x1 - x) / Math.max(1, W * 0.2);
        const ez = Math.min(z3 - z0, z1 - z3) / Math.max(1, L * 0.2);
        const f = Math.min(1, ex, ez);
        h *= f * f * (3 - 2 * f);
      }
      heights[(z3 - z0) * W + (x - x0)] = h;
      bottoms[(z3 - z0) * W + (x - x0)] = bottom;
    }
  }
  const water = op.waterLevel !== void 0 ? ctx.source(op.water ?? "water") : null;
  const at = (x, z3) => {
    if (x < x0 || x > x1 || z3 < z0 || z3 > z1) return -Infinity;
    return heights[(z3 - z0) * W + (x - x0)];
  };
  for (let z3 = z0; z3 <= z1; z3++) {
    for (let x = x0; x <= x1; x++) {
      const h = at(x, z3);
      if (h === -Infinity) continue;
      const top = y0 + Math.round(h);
      const bottom = Math.round(bottoms[(z3 - z0) * W + (x - x0)]);
      let steep = 0;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1]
      ]) {
        const nh = at(x + dx, z3 + dz);
        if (nh !== -Infinity) steep = Math.max(steep, Math.abs(nh - h));
      }
      const exposed = steep > 2.2;
      for (let y = bottom; y <= top; y++) {
        const src = y === top ? exposed ? core : surface : y > top - depth ? exposed ? core : sub : core;
        ctx.put(x, y, z3, src);
      }
      if (water && op.waterLevel !== void 0) {
        for (let y = top + 1; y <= op.waterLevel; y++) ctx.put(x, y, z3, water);
      }
    }
  }
}
var TREE_DEFAULTS = {
  oak: { log: "oak_log", leaves: "oak_leaves" },
  big_oak: { log: "oak_log", leaves: "oak_leaves" },
  birch: { log: "birch_log", leaves: "birch_leaves" },
  spruce: { log: "spruce_log", leaves: "spruce_leaves" },
  pine: { log: "spruce_log", leaves: "spruce_leaves" },
  dark_oak: { log: "dark_oak_log", leaves: "dark_oak_leaves" },
  jungle: { log: "jungle_log", leaves: "jungle_leaves" },
  acacia: { log: "acacia_log", leaves: "acacia_leaves" },
  cherry: { log: "cherry_log", leaves: "cherry_leaves" },
  willow: { log: "oak_log", leaves: "oak_leaves" },
  palm: { log: "jungle_log", leaves: "jungle_leaves" },
  dead: { log: "oak_log", leaves: "" },
  bush: { log: "oak_log", leaves: "oak_leaves" },
  fantasy: { log: "dark_oak_log", leaves: "oak_leaves" }
};
var TreeBuilder = class {
  constructor(ctx, base, logRef, leavesRef, seed) {
    this.ctx = ctx;
    this.base = base;
    this.logs = {
      x: ctx.source(logRef, { axis: "x" }),
      y: ctx.source(logRef, { axis: "y" }),
      z: ctx.source(logRef, { axis: "z" })
    };
    this.leaves = leavesRef ? ctx.source(leavesRef, { persistent: "true" }) : null;
    this.rnd = makeRng(seed);
  }
  ctx;
  base;
  logs;
  leaves;
  rnd;
  range(a, b) {
    return a + this.rnd() * (b - a);
  }
  log(x, y, z3, axis2 = "y") {
    const [bx, by, bz] = this.base;
    this.ctx.put(bx + x, by + y, bz + z3, this.logs[axis2]);
  }
  leaf(x, y, z3) {
    if (!this.leaves) return;
    const [bx, by, bz] = this.base;
    if (this.ctx.get(bx + x, by + y, bz + z3) !== 0) return;
    this.ctx.put(bx + x, by + y, bz + z3, this.leaves);
  }
  /** Straight trunk, optionally 2×2 / 3×3. */
  trunk(height, width = 1, fromY = 0) {
    for (let y = fromY; y < height; y++) {
      for (let dz = 0; dz < width; dz++)
        for (let dx = 0; dx < width; dx++)
          this.log(dx - (width > 2 ? 1 : 0), y, dz - (width > 2 ? 1 : 0));
    }
  }
  /** Log line from a to b with the axis following the dominant direction of each step. */
  branch(a, b) {
    const n = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]), 1);
    let prev = [Math.round(a[0]), Math.round(a[1]), Math.round(a[2])];
    for (let i = 0; i <= n; i++) {
      const p = [
        Math.round(a[0] + (b[0] - a[0]) * i / n),
        Math.round(a[1] + (b[1] - a[1]) * i / n),
        Math.round(a[2] + (b[2] - a[2]) * i / n)
      ];
      const dx = Math.abs(p[0] - prev[0]);
      const dy = Math.abs(p[1] - prev[1]);
      const dz = Math.abs(p[2] - prev[2]);
      const axis2 = dy >= dx && dy >= dz ? "y" : dx >= dz ? "x" : "z";
      this.log(p[0], p[1], p[2], i === 0 ? "y" : axis2);
      prev = p;
    }
  }
  /** Leaf blob (ellipsoid) with a ragged, hand-placed looking edge. */
  blob(c, rx, ry, rz, ragged = 0.35) {
    const [bx, by, bz] = this.base;
    for (let y = Math.floor(-ry - 1); y <= Math.ceil(ry + 1); y++) {
      for (let z3 = Math.floor(-rz - 1); z3 <= Math.ceil(rz + 1); z3++) {
        for (let x = Math.floor(-rx - 1); x <= Math.ceil(rx + 1); x++) {
          const d = (x / (rx + 0.5)) ** 2 + (y / (ry + 0.5)) ** 2 + (z3 / (rz + 0.5)) ** 2;
          if (d >= 1) continue;
          if (d > 1 - ragged) {
            const h = hash3(bx + c[0] + x, by + c[1] + y, bz + c[2] + z3, 77);
            if (h < (d - (1 - ragged)) / ragged) continue;
          }
          this.leaf(Math.round(c[0]) + x, Math.round(c[1]) + y, Math.round(c[2]) + z3);
        }
      }
    }
  }
  /** Strand of leaves hanging down (willows). */
  hang(x, y, z3, length) {
    for (let i = 0; i < length; i++) this.leaf(x, y - i, z3);
  }
};
function tree(ctx, op) {
  const def = TREE_DEFAULTS[op.kind];
  const [ax, ay, az] = ctx.toWorld(op.at[0], op.at[1], op.at[2]);
  const seed = (op.seed ?? ctx.seed) ^ Math.imul(ax, 73856093) ^ Math.imul(az, 19349663) ^ ay;
  let leaves = op.leaves ?? def.leaves;
  if (op.kind === "fantasy" && !op.leaves && ctx.catalog.has("flowering_azalea_leaves")) {
    ctx.paletteDefs["~fantasy_leaves"] ??= {
      mix: { azalea_leaves: 3, flowering_azalea_leaves: 1, oak_leaves: 2 },
      scale: 3
    };
    leaves = "~fantasy_leaves";
  }
  const t = new TreeBuilder(ctx, op.at, op.log ?? def.log, leaves, seed);
  const r = (a, b) => t.range(a, b);
  const ri = (a, b) => Math.floor(t.range(a, b + 1));
  const H = op.height;
  const R = op.radius;
  switch (op.kind) {
    case "oak": {
      const h = H ?? ri(5, 7);
      t.trunk(h);
      const rad = R ?? r(2.2, 3);
      t.blob([0, h - 1, 0], rad, rad * 0.7, rad);
      for (let i = 0; i < 3; i++) {
        const a = r(0, Math.PI * 2);
        t.blob(
          [Math.cos(a) * rad * 0.7, h - 2 + r(-0.5, 1), Math.sin(a) * rad * 0.7],
          rad * 0.6,
          rad * 0.5,
          rad * 0.6
        );
      }
      break;
    }
    case "big_oak":
    case "fantasy": {
      const fantasy = op.kind === "fantasy";
      const h = H ?? (fantasy ? ri(14, 22) : ri(10, 15));
      const width = h >= 16 ? 2 : 1;
      t.trunk(Math.round(h * 0.75), width);
      const lo = width > 2 ? -1 : 0;
      const hi = lo + width - 1;
      for (const [dx, dz] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1]
      ]) {
        const len = ri(1, fantasy ? 3 : 2);
        const sx = dx > 0 ? hi + 1 : dx < 0 ? lo - 1 : lo + ri(0, width - 1);
        const sz = dz > 0 ? hi + 1 : dz < 0 ? lo - 1 : lo + ri(0, width - 1);
        for (let i = 0; i < len; i++) t.log(sx + dx * i, 0, sz + dz * i, dx !== 0 ? "x" : "z");
      }
      const branches = fantasy ? ri(6, 9) : ri(4, 6);
      const rad = R ?? (fantasy ? r(3.5, 4.5) : r(2.5, 3.2));
      for (let i = 0; i < branches; i++) {
        const a = i / branches * Math.PI * 2 + r(-0.4, 0.4);
        const startY = Math.round(h * r(0.4, 0.7));
        const len = r(h * 0.25, h * 0.45);
        const end = [Math.cos(a) * len, startY + len * r(0.4, 0.8), Math.sin(a) * len];
        t.branch([0, startY, 0], end);
        t.blob(end, rad * r(0.8, 1.1), rad * 0.6, rad * r(0.8, 1.1));
      }
      t.branch([0, Math.round(h * 0.7), 0], [r(-1, 1), h, r(-1, 1)]);
      t.blob([0, h, 0], rad * 1.1, rad * 0.75, rad * 1.1);
      break;
    }
    case "birch": {
      const h = H ?? ri(6, 9);
      t.trunk(h);
      const rad = R ?? 2;
      t.blob([0, h - 2, 0], rad, 2.2, rad, 0.25);
      t.leaf(0, h, 0);
      break;
    }
    case "spruce":
    case "pine": {
      const pine = op.kind === "pine";
      const h = H ?? (pine ? ri(14, 20) : ri(10, 16));
      t.trunk(h - 1);
      const start = pine ? Math.round(h * 0.55) : 2;
      const maxR = R ?? (pine ? 2.6 : r(3, 4));
      for (let y = start; y <= h; y++) {
        const k = (h - y) / Math.max(1, h - start);
        const wobble = (y - start) % 2 === 0 ? 1 : 0.6;
        const rad = Math.max(0, maxR * k * wobble);
        if (rad < 0.6) {
          t.leaf(0, y, 0);
          continue;
        }
        t.blob([0, y, 0], rad, 0.01, rad, 0.3);
      }
      t.leaf(0, h + 1, 0);
      break;
    }
    case "dark_oak": {
      const h = H ?? ri(6, 9);
      t.trunk(h, 2);
      const rad = R ?? r(4, 5);
      t.blob([0.5, h, 0.5], rad, 2, rad);
      for (let i = 0; i < 3; i++) {
        const a = r(0, Math.PI * 2);
        const end = [Math.cos(a) * 3, h - r(1, 3), Math.sin(a) * 3];
        t.branch([0, h - 3, 0], end);
        t.blob(end, 2.2, 1.4, 2.2);
      }
      break;
    }
    case "jungle": {
      const h = H ?? ri(16, 24);
      t.trunk(h, 2);
      const rad = R ?? 4;
      t.blob([0.5, h, 0.5], rad, 2, rad);
      for (let y = Math.round(h * 0.5); y < h - 3; y += ri(3, 5)) {
        const a = r(0, Math.PI * 2);
        const end = [Math.cos(a) * 3, y + 1, Math.sin(a) * 3];
        t.branch([0, y, 0], end);
        t.blob(end, 2, 1, 2);
      }
      break;
    }
    case "acacia": {
      const h = H ?? ri(6, 8);
      const lean = r(0, Math.PI * 2);
      const mid = [
        Math.round(Math.cos(lean) * 2),
        Math.round(h * 0.55),
        Math.round(Math.sin(lean) * 2)
      ];
      t.branch([0, 0, 0], mid);
      for (const s of [1, -1]) {
        const a = lean + s * r(0.6, 1.3);
        const end = [mid[0] + Math.cos(a) * 3, h, mid[2] + Math.sin(a) * 3];
        t.branch(mid, end);
        t.blob([end[0], end[1] + 1, end[2]], R ?? 3.2, 0.6, R ?? 3.2, 0.25);
      }
      break;
    }
    case "cherry": {
      const h = H ?? ri(6, 9);
      t.trunk(Math.round(h * 0.5));
      const rad = R ?? r(3.5, 4.5);
      for (const s of [0, 1, 2]) {
        const a = s / 3 * Math.PI * 2 + r(-0.5, 0.5);
        const end = [Math.cos(a) * 3, h - r(0, 2), Math.sin(a) * 3];
        t.branch([0, Math.round(h * 0.45), 0], end);
        t.blob([end[0], end[1] + 1, end[2]], rad, rad * 0.55, rad);
        for (let k = 0; k < 6; k++) {
          t.hang(
            Math.round(end[0] + r(-rad, rad) * 0.8),
            Math.round(end[1]) - 1,
            Math.round(end[2] + r(-rad, rad) * 0.8),
            ri(1, 2)
          );
        }
      }
      break;
    }
    case "willow": {
      const h = H ?? ri(7, 10);
      t.trunk(h, h > 9 ? 2 : 1);
      const rad = R ?? r(4, 5.5);
      t.blob([0, h, 0], rad, rad * 0.5, rad);
      for (let i = 0; i < 4; i++) {
        const a = r(0, Math.PI * 2);
        const end = [Math.cos(a) * rad * 0.6, h - 1, Math.sin(a) * rad * 0.6];
        t.branch([0, h - 3, 0], end);
      }
      for (let z3 = -Math.ceil(rad); z3 <= Math.ceil(rad); z3++) {
        for (let x = -Math.ceil(rad); x <= Math.ceil(rad); x++) {
          const d = Math.sqrt(x * x + z3 * z3) / rad;
          if (d < 0.55 || d > 1.02 || t.rnd() > 0.55) continue;
          t.hang(
            x,
            Math.round(h - rad * 0.3 * Math.sqrt(Math.max(0, 1 - d * d))),
            z3,
            ri(3, Math.max(4, Math.round(h * 0.6)))
          );
        }
      }
      break;
    }
    case "palm": {
      const h = H ?? ri(7, 11);
      const a = r(0, Math.PI * 2);
      const bend = r(2, 4);
      let top = [0, 0, 0];
      for (let y = 0; y < h; y++) {
        const k = (y / h) ** 2 * bend;
        const p = [Math.round(Math.cos(a) * k), y, Math.round(Math.sin(a) * k)];
        t.log(p[0], p[1], p[2]);
        top = p;
      }
      for (let i = 0; i < 8; i++) {
        const fa = i / 8 * Math.PI * 2;
        const len = R ?? r(3.5, 5);
        for (let s = 1; s <= len; s++) {
          const droop = s > len * 0.5 ? Math.round((s - len * 0.5) * 0.8) : 0;
          t.leaf(
            Math.round(top[0] + Math.cos(fa) * s),
            top[1] + 1 - droop,
            Math.round(top[2] + Math.sin(fa) * s)
          );
        }
      }
      t.leaf(top[0], top[1] + 1, top[2]);
      break;
    }
    case "dead": {
      const h = H ?? ri(5, 9);
      t.trunk(h);
      for (let i = 0; i < ri(2, 4); i++) {
        const a = r(0, Math.PI * 2);
        const y = ri(Math.round(h * 0.4), h - 1);
        t.branch([0, y, 0], [Math.cos(a) * r(2, 3.5), y + r(1, 3), Math.sin(a) * r(2, 3.5)]);
      }
      break;
    }
    case "bush": {
      const rad = R ?? r(1.2, 2);
      t.log(0, 0, 0);
      t.blob([0, 0.3, 0], rad, rad * 0.75, rad, 0.4);
      break;
    }
  }
}
function scatter(ctx, op, placeComponent) {
  const [x0, x1] = sortPair(op.from[0], op.to[0]);
  const [y0, y1] = sortPair(op.from[1], op.to[1]);
  const [z0, z1] = sortPair(op.from[2], op.to[2]);
  const on = op.on ? (() => {
    const names = /* @__PURE__ */ new Set();
    for (const ref of op.on ?? [])
      ctx.resolver.namesOf(ref, ctx.where).names.forEach((n) => names.add(n));
    return names;
  })() : null;
  const src = op.block ? ctx.source(op.block) : null;
  if (!src && !op.component && !op.tree) {
    ctx.error('scatter needs "block", "component" or "tree".');
    return;
  }
  if (op.component && !ctx.components[op.component]) {
    ctx.error(`scatter: unknown component "${op.component}".`);
    return;
  }
  const seed = (op.seed ?? ctx.seed) ^ 23719;
  const spacing = op.spacing ?? 0;
  const cell = Math.max(1, spacing);
  const placed = /* @__PURE__ */ new Map();
  const farEnough = (x, z3) => {
    if (spacing <= 0) return true;
    const gx = Math.floor(x / cell);
    const gz = Math.floor(z3 / cell);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const [px, pz] of placed.get(`${gx + dx},${gz + dz}`) ?? []) {
          if ((px - x) ** 2 + (pz - z3) ** 2 < spacing * spacing) return false;
        }
      }
    }
    return true;
  };
  const targets = [];
  for (let z3 = z0; z3 <= z1; z3++) {
    for (let x = x0; x <= x1; x++) {
      const [wx, , wz] = ctx.toWorld(x, 0, z3);
      if (hash3(wx, 0, wz, seed) >= op.density) continue;
      for (let y = y1; y >= y0; y--) {
        const id = ctx.get(x, y, z3);
        if (id === 0) continue;
        const name = ctx.palette.get(id).name;
        if (isReplaceablePlant(name)) continue;
        const above = ctx.get(x, y + 1, z3);
        if (above !== 0 && !isReplaceablePlant(ctx.palette.get(above).name)) break;
        if (on ? on.has(name) : !/leaves|water|lava|glass/.test(name)) targets.push([x, y + 1, z3]);
        break;
      }
    }
  }
  for (const [x, y, z3] of targets) {
    if (!farEnough(x, z3)) continue;
    const key = `${Math.floor(x / cell)},${Math.floor(z3 / cell)}`;
    placed.set(key, [...placed.get(key) ?? [], [x, z3]]);
    const h = hash3(x, y, z3, seed ^ 4660);
    if (src) ctx.put(x, y, z3, src);
    else if (op.component) placeComponent(op.component, [x, y, z3], Math.floor(h * 4) * 90);
    else if (op.tree)
      tree(ctx, { type: "tree", kind: op.tree, at: [x, y, z3], seed: Math.floor(h * 1e6) });
  }
}

// packages/block-compiler/src/ops/ground.ts
function worldRect(ctx, from, to) {
  const a = ctx.toWorld(from[0], 0, from[2]);
  const b = ctx.toWorld(to[0], 0, to[2]);
  return {
    x0: Math.min(a[0], b[0]),
    x1: Math.max(a[0], b[0]),
    z0: Math.min(a[2], b[2]),
    z1: Math.max(a[2], b[2])
  };
}
function outside(r, circle, x, z3) {
  if (!circle) {
    const dx = Math.max(r.x0 - x, 0, x - r.x1);
    const dz = Math.max(r.z0 - z3, 0, z3 - r.z1);
    return Math.hypot(dx, dz);
  }
  const cx = (r.x0 + r.x1) / 2;
  const cz = (r.z0 + r.z1) / 2;
  const rx = (r.x1 - r.x0) / 2 + 0.5;
  const rz = (r.z1 - r.z0) / 2 + 0.5;
  const n = Math.hypot((x - cx) / rx, (z3 - cz) / rz);
  return n <= 1 ? 0 : (n - 1) * Math.min(rx, rz);
}
function smoothstep(t) {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}
function mostCommon(counts) {
  let best = null;
  let n = 0;
  for (const [id, c] of counts)
    if (c > n) {
      best = id;
      n = c;
    }
  return best;
}
function groundLayers(ctx, op, columns) {
  const depth = op.depth ?? 3;
  const tops = /* @__PURE__ */ new Map();
  const subs = /* @__PURE__ */ new Map();
  const cores = /* @__PURE__ */ new Map();
  const bump = (m, id) => {
    if (id !== 0 && ctx.classOf(id) === "ground") m.set(id, (m.get(id) ?? 0) + 1);
  };
  const step = Math.max(1, Math.floor(columns.length / 400));
  for (let i = 0; i < columns.length; i += step) {
    const [x, z3, g] = columns[i];
    if (g === null) continue;
    bump(tops, ctx.volume.get(x, g, z3));
    for (let d = 1; d <= Math.max(1, depth); d++) bump(subs, ctx.volume.get(x, g - d, z3));
    bump(cores, ctx.volume.get(x, g - depth - 3, z3));
  }
  const pick = (ref, found, fallback) => {
    if (ref) return ctx.source(ref);
    const id = mostCommon(found);
    return id !== null ? { id } : ctx.source(fallback);
  };
  return {
    surface: pick(op.surface, tops, "grass_block"),
    sub: pick(op.subsurface, subs, "dirt"),
    core: pick(op.core, cores, "stone"),
    depth
  };
}
function topOfScan(ctx) {
  if (ctx.siteBounds) return ctx.siteBounds.max[1];
  const v = ctx.volume;
  return v.maxChunkY === -Infinity ? 0 : v.maxChunkY * 16 + 15;
}
function bottomOfScan(ctx) {
  if (ctx.siteBounds) return ctx.siteBounds.min[1];
  const v = ctx.volume;
  return v.minChunkY === Infinity ? -1 : v.minChunkY * 16;
}
function flatten(ctx, op) {
  ctx.groundProvs.add(ctx.prov);
  const r = worldRect(ctx, op.from, op.to);
  const circle = op.shape === "circle";
  const blend = op.blend ?? 4;
  const columns = [];
  const inside = [];
  for (let z3 = r.z0 - blend; z3 <= r.z1 + blend; z3++)
    for (let x = r.x0 - blend; x <= r.x1 + blend; x++) {
      const d = outside(r, circle, x, z3);
      if (d > blend + 0.5 || blend === 0 && d > 0) continue;
      const g = ctx.groundAt(x, z3);
      columns.push([x, z3, g]);
      if (d === 0 && g !== null) inside.push(g);
    }
  if (!columns.length) return;
  const ty = ctx.transform.ty;
  let level;
  if (op.level !== void 0) level = op.level + ty;
  else if (inside.length) {
    inside.sort((a, b) => a - b);
    level = inside[Math.floor(inside.length / 2)] + 1;
  } else level = ty;
  const layers2 = groundLayers(ctx, op, columns);
  const bottom = bottomOfScan(ctx);
  const top = topOfScan(ctx);
  const covered = (id) => id !== 0 && /^(grass_block|mycelium|podzol|dirt_path|grass_path)$/.test(ctx.palette.get(id).name);
  for (const [x, z3, g0] of columns) {
    const d = outside(r, circle, x, z3);
    const g = g0 ?? bottom - 1;
    const w = d === 0 ? 1 : smoothstep(1 - d / (blend + 1));
    const target = Math.round(g + (level - 1 - g) * w);
    const fillAt = (y) => {
      const src = y === target ? layers2.surface : y > target - layers2.depth ? layers2.sub : layers2.core;
      ctx.putWorldSource(x, y, z3, src);
    };
    if (target > g) {
      if (g0 !== null && layers2.depth > 0 && covered(ctx.volume.get(x, g, z3)))
        ctx.putWorldSource(x, g, z3, layers2.sub);
      for (let y = Math.max(g + 1, bottom); y <= target; y++) fillAt(y);
    } else if (target < g) {
      for (let y = g + 2; y >= g + 1; y--) {
        const id = ctx.volume.get(x, y, z3);
        if (id !== 0 && isReplaceablePlant(ctx.palette.get(id).name)) ctx.putWorld(x, y, z3, 0);
      }
      for (let y = g; y > target; y--) ctx.putWorld(x, y, z3, 0);
      ctx.putWorldSource(x, target, z3, layers2.surface);
    }
    if (d === 0 && op.clear !== false) {
      for (let y = top; y > target; y--)
        if (ctx.volume.get(x, y, z3) !== 0) ctx.putWorld(x, y, z3, 0);
    }
  }
}
function foundation(ctx, op) {
  const r = worldRect(ctx, op.from, op.to);
  const circle = op.shape === "circle";
  const topY = Math.max(op.from[1], op.to[1]) + ctx.transform.ty;
  const depth = op.depth ?? 1;
  const src = ctx.source(op.block);
  const spacing = op.spacing ?? 4;
  const isPillar = (x, z3) => {
    if (op.style !== "pillars") return true;
    const ex = x === r.x0 || x === r.x1;
    const ez = z3 === r.z0 || z3 === r.z1;
    if (circle) {
      const rim = outside(r, true, x, z3) === 0 && outside({ x0: r.x0 + 1, x1: r.x1 - 1, z0: r.z0 + 1, z1: r.z1 - 1 }, true, x, z3) > 0;
      return rim && (Math.abs(x - r.x0) + Math.abs(z3 - r.z0)) % spacing === 0;
    }
    if (ex && ez) return true;
    if (ez) return (x - r.x0) % spacing === 0;
    if (ex) return (z3 - r.z0) % spacing === 0;
    return false;
  };
  const columns = [];
  let floating = 0;
  for (let z3 = r.z0; z3 <= r.z1; z3++)
    for (let x = r.x0; x <= r.x1; x++) {
      if (circle && outside(r, true, x, z3) > 0) continue;
      if (!isPillar(x, z3)) continue;
      const g = ctx.groundAt(x, z3);
      if (g === null) {
        floating++;
        continue;
      }
      columns.push([x, z3, g]);
    }
  for (const [x, z3, g] of columns) {
    for (let y = g - depth + 1; y <= topY; y++) ctx.putWorldSource(x, y, z3, src);
  }
  if (floating)
    ctx.warn(
      `foundation: no ground under ${floating} column(s); they were left empty (ground comes from the site or from terrain/flatten).`
    );
}
function path(ctx, op) {
  ctx.groundProvs.add(ctx.prov);
  const name = op.block ?? ["dirt_path", "grass_path", "gravel"].find((n) => ctx.catalog.has(n));
  const src = ctx.source(name ?? "gravel");
  const edge = op.edge ? ctx.source(op.edge) : null;
  const half = (op.width ?? 3) / 2;
  const pts = op.points.map(([x, z3]) => {
    const w = ctx.toWorld(x, 0, z3);
    return [w[0], w[2]];
  });
  const dist = /* @__PURE__ */ new Map();
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, az] = pts[i];
    const [bx, bz] = pts[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    const minX = Math.floor(Math.min(ax, bx) - half);
    const maxX = Math.ceil(Math.max(ax, bx) + half);
    const minZ = Math.floor(Math.min(az, bz) - half);
    const maxZ = Math.ceil(Math.max(az, bz) + half);
    for (let z3 = minZ; z3 <= maxZ; z3++)
      for (let x = minX; x <= maxX; x++) {
        const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z3 - az) * (bz - az)) / (len * len)));
        const d = Math.hypot(x - (ax + t * (bx - ax)), z3 - (az + t * (bz - az)));
        if (d > half) continue;
        const key = (x + 32768) * 65536 + (z3 + 32768);
        const prev = dist.get(key);
        if (!prev || d < prev.d) dist.set(key, { x, z: z3, d });
      }
  }
  const cells = [];
  for (const { x, z: z3, d } of dist.values()) {
    if (ctx.waterAt(x, z3) !== null) continue;
    const g = ctx.groundAt(x, z3);
    if (g !== null) cells.push([x, z3, g, d]);
  }
  const seed = ctx.seed ^ 2471;
  for (const [x, z3, g, d] of cells) {
    const atEdge = edge && d > half - 1 && hash3(x, g, z3, seed) < 0.6;
    ctx.putWorldSource(x, g, z3, atEdge ? edge : src);
    if (op.clear !== false) {
      for (let y = g + 1; y <= g + 2; y++) {
        const id = ctx.volume.get(x, y, z3);
        if (id !== 0 && isReplaceablePlant(ctx.palette.get(id).name)) ctx.putWorld(x, y, z3, 0);
      }
    }
  }
}

// packages/block-compiler/src/compileBuildSpec.ts
var BuildSpecError = class extends Error {
  errors;
  constructor(errors) {
    super(`Invalid build spec: ${errors.join("; ")}`);
    this.name = "BuildSpecError";
    this.errors = errors;
  }
};
var MAX_ERRORS = 40;
function versionHint() {
  const majors = [...new Set(listVersions().map((v) => v.major))];
  return `Supported: ${majors[majors.length - 1]} \u2026 ${majors[0]} (e.g. "1.21.4", "1.20.1", "1.16.5", "1.12.2", "${listVersions()[0]?.id}").`;
}
function compileBuildSpec(input, options = {}) {
  const started = performance.now();
  const validation = validateBuildSpec(input);
  if (!validation.success) throw new BuildSpecError(validation.errors);
  const spec = validation.data;
  const version = resolveVersion(spec.minecraftVersion);
  if (!version) {
    throw new BuildSpecError([
      `minecraftVersion: "${spec.minecraftVersion}" is not a known Minecraft Java release. ${versionHint()}`
    ]);
  }
  const catalog = getCatalog(version);
  const sparse = new SparseVolume();
  const palette = new InternalPalette(catalog);
  const paletteDefs = { ...spec.palette ?? {} };
  const seed = spec.seed ?? hashString(spec.name) % 1e5;
  const resolver = new BlockResolver(catalog, palette, paletteDefs, seed);
  const ctx = new CompileContext(
    spec,
    catalog,
    sparse,
    palette,
    resolver,
    options.scriptRunner,
    paletteDefs,
    spec.components ?? {}
  );
  const site = spec.site ? options.site : void 0;
  if (spec.site && !site)
    throw new BuildSpecError([
      `site: "${spec.site.id}" is not available. Import it again (import_site) or remove "site".`
    ]);
  let siteStates = [];
  if (site) {
    if (spec.size)
      throw new BuildSpecError([`size: a build on a site takes the site's size; remove "size".`]);
    const siteVersion = resolveVersion(site.version);
    if (siteVersion && getCatalog(siteVersion).version.dataset !== catalog.version.dataset)
      throw new BuildSpecError([
        `minecraftVersion: this site comes from Minecraft ${site.version}; set "minecraftVersion": "${site.version}" so the blocks match the world.`
      ]);
    siteStates = loadSite(ctx, site);
  }
  const runner = new OperationRunner(ctx, options.scriptTimeoutMs ?? 2e4);
  try {
    spec.operations.forEach((op, i) => runner.run(op, `operations[${i}]`, []));
  } catch (error) {
    if (error instanceof CompileLimitError) throw new BuildSpecError([error.message]);
    throw error;
  }
  if (resolver.errors.length > 0) {
    const errors = resolver.errors.slice(0, MAX_ERRORS);
    if (resolver.errors.length > MAX_ERRORS)
      errors.push(`\u2026and ${resolver.errors.length - MAX_ERRORS} more errors.`);
    throw new BuildSpecError(errors);
  }
  completeMultiBlocks(sparse, palette);
  const { volume, clipped } = finalize(sparse, palette, spec, ctx);
  applyAutoStates(volume, palette.entries, catalog);
  applyRedstoneShapes(volume, palette.entries, catalog);
  const circuit = spec.circuit ? runBuildCircuit(volume, spec.circuit, catalog) : void 0;
  const compact = volume.compact();
  let siteDiff;
  if (site) {
    const changed = new Uint8Array(compact.data.length);
    let changes = 0;
    for (let i = 0; i < changed.length; i++) {
      if (compact.palette[compact.data[i]] !== siteStates[site.data[i]]) {
        changed[i] = 1;
        changes++;
      }
    }
    for (const be of ctx.blockEntities.values()) {
      const i = compact.index(
        be.x - compact.origin[0],
        be.y - compact.origin[1],
        be.z - compact.origin[2]
      );
      if (i >= 0 && i < changed.length && !changed[i]) {
        changed[i] = 1;
        changes++;
      }
    }
    siteDiff = { changed, changes };
  }
  const warnings = [...resolver.notes, ...ctx.warnings];
  for (const key of Object.keys(spec.palette ?? {})) {
    if (catalog.has(key)) {
      warnings.push(
        `Palette key "${key}" is also a block name: everywhere you wrote "${key}" the palette entry was used. Write "minecraft:${key}" for the plain block, or rename the key.`
      );
    }
  }
  if (clipped > 0) {
    warnings.push(
      site ? `${clipped} block(s) fell outside the site and were dropped: import a bigger area to build there.` : `${clipped} block(s) fell outside the declared size ${spec.size?.x}\xD7${spec.size?.y}\xD7${spec.size?.z} and were dropped.`
    );
  }
  if (ctx.outOfRangeWrites > 0)
    warnings.push(`${ctx.outOfRangeWrites} block(s) were beyond \xB130000 and were skipped.`);
  const counts = compact.counts();
  if (!site && counts.size === 0)
    warnings.push("The build is empty: no operation placed any block.");
  const anchor = spec.anchor ? [
    spec.anchor[0] - compact.origin[0],
    spec.anchor[1] - compact.origin[1],
    spec.anchor[2] - compact.origin[2]
  ] : (
    // Default: horizontal centre, at spec y=0 (ground level by convention) when the build has it.
    [
      Math.floor(compact.sizeX / 2),
      Math.min(compact.sizeY - 1, Math.max(0, -compact.origin[1])),
      Math.floor(compact.sizeZ / 2)
    ]
  );
  return {
    spec,
    version,
    volume: compact,
    warnings: dedupeWarnings(warnings),
    provTable: ctx.provTable,
    blockCount: [...counts.values()].reduce((a, b) => a + b, 0),
    palette: [...counts.keys()].sort(),
    anchor,
    compileMs: Math.round(performance.now() - started),
    ...circuit ? { circuit } : {},
    ...siteDiff ? { site: siteDiff } : {}
  };
}
function loadSite(ctx, site) {
  const unknown = /* @__PURE__ */ new Set();
  const ids = site.palette.map((state, i2) => {
    if (i2 === 0 || /^minecraft:(cave_|void_)?air$/.test(state)) return 0;
    let n = ctx.catalog.normalize(state);
    if (!n.ok) n = ctx.catalog.normalize(blockNameOf(state));
    if (!n.ok) {
      unknown.add(blockNameOf(state));
      n = ctx.catalog.normalize("stone");
    }
    return n.ok ? ctx.palette.addRaw(n.name, n.props, 0) : 0;
  });
  if (unknown.size)
    ctx.warnings.add(
      `The site has blocks this version doesn't know, shown as stone: ${[...unknown].slice(0, 8).join(", ")}.`
    );
  const [sx, sy, sz] = site.size;
  const [mx, my, mz] = site.min;
  let i = 0;
  for (let y = 0; y < sy; y++)
    for (let z3 = 0; z3 < sz; z3++)
      for (let x = 0; x < sx; x++, i++) {
        const id = ids[site.data[i]];
        if (id !== 0) ctx.volume.set(mx + x, my + y, mz + z3, id, 0);
      }
  ctx.siteBounds = { min: [mx, my, mz], max: [mx + sx - 1, my + sy - 1, mz + sz - 1] };
  for (const be of site.blockEntities) {
    const [x, y, z3] = [mx + be.pos[0], my + be.pos[1], mz + be.pos[2]];
    const id = ids[site.data[be.pos[0] + sx * (be.pos[2] + sz * be.pos[1])]] ?? 0;
    if (id === 0) continue;
    ctx.siteEntities.set(`${x},${y},${z3}`, {
      x,
      y,
      z: z3,
      name: ctx.palette.get(id).name,
      data: be.data
    });
  }
  return ids.map((id) => ctx.palette.get(id).state);
}
function dedupeWarnings(list2) {
  const out = [...new Set(list2)];
  if (out.length > 25) return [...out.slice(0, 25), `\u2026and ${out.length - 25} more warnings.`];
  return out;
}
function finalize(sparse, palette, spec, ctx) {
  const states = palette.entries.map((e) => e.state);
  let min;
  let max;
  if (spec.size) {
    min = [0, 0, 0];
    max = [spec.size.x - 1, spec.size.y - 1, spec.size.z - 1];
  } else if (ctx.siteBounds) {
    min = ctx.siteBounds.min;
    max = ctx.siteBounds.max;
  } else {
    const b = sparse.bounds();
    if (!b) return { volume: new BlockVolume(1, 1, 1, [0, 0, 0], states), clipped: 0 };
    min = b.min;
    max = b.max;
  }
  const sx = max[0] - min[0] + 1;
  const sy = max[1] - min[1] + 1;
  const sz = max[2] - min[2] + 1;
  if (sx * sy * sz > 12e7) {
    throw new BuildSpecError([
      `The build's bounding box ${sx}\xD7${sy}\xD7${sz} is too large (max ~120 million cells). Check coordinates for a typo or split it into parts.`
    ]);
  }
  const data = new Uint16Array(sx * sy * sz);
  const prov = new Uint16Array(sx * sy * sz);
  let clipped = 0;
  sparse.forEach((x, y, z3, id, p) => {
    const lx = x - min[0];
    const ly = y - min[1];
    const lz = z3 - min[2];
    if (lx < 0 || ly < 0 || lz < 0 || lx >= sx || ly >= sy || lz >= sz) {
      clipped++;
      return;
    }
    const i = lx + sx * (lz + sz * ly);
    data[i] = id;
    prov[i] = p;
  });
  const blockEntities = [];
  for (const [key, be] of ctx.siteEntities) {
    if (ctx.blockEntities.has(key)) continue;
    const lx = be.x - min[0];
    const ly = be.y - min[1];
    const lz = be.z - min[2];
    if (lx < 0 || ly < 0 || lz < 0 || lx >= sx || ly >= sy || lz >= sz) continue;
    const id = data[lx + sx * (lz + sz * ly)];
    if (id === 0 || palette.get(id).name !== be.name) continue;
    blockEntities.push({ id: `minecraft:${be.name}`, pos: [lx, ly, lz], data: be.data });
  }
  for (const be of ctx.blockEntities.values()) {
    const lx = be.x - min[0];
    const ly = be.y - min[1];
    const lz = be.z - min[2];
    if (lx < 0 || ly < 0 || lz < 0 || lx >= sx || ly >= sy || lz >= sz) continue;
    const id = data[lx + sx * (lz + sz * ly)];
    if (id === 0) continue;
    blockEntities.push({
      id: `minecraft:${palette.get(id).name}`,
      pos: [lx, ly, lz],
      data: be.data
    });
  }
  return { volume: new BlockVolume(sx, sy, sz, min, states, data, prov, blockEntities), clipped };
}
var OperationRunner = class {
  constructor(ctx, scriptTimeoutMs) {
    this.ctx = ctx;
    this.scriptTimeoutMs = scriptTimeoutMs;
  }
  ctx;
  scriptTimeoutMs;
  depth = 0;
  run(op, path2, trail) {
    const ctx = this.ctx;
    const label2 = op.id ? `${path2} (${op.id})` : path2;
    const prevWhere = ctx.where;
    const prevMask = ctx.mask;
    ctx.where = op.id ? `${path2} "${op.id}"` : path2;
    if (op.mask) ctx.mask = ctx.parseMask(op.mask);
    try {
      if (op.type === "group") {
        this.transformed(op, Transform.translate(...op.offset ?? [0, 0, 0]), () => {
          op.operations.forEach(
            (child, i) => this.run(child, `${path2}.operations[${i}]`, [...trail, label2])
          );
        });
        return;
      }
      if (op.type === "place") {
        const comp = ctx.components[op.component];
        if (!comp) {
          ctx.error(
            `unknown component "${op.component}". Defined: ${Object.keys(ctx.components).join(", ") || "none"}.`
          );
          return;
        }
        this.placeComponent(op.component, comp, op, trail, label2);
        return;
      }
      ctx.enterProv([...trail, label2].join(" > "));
      this.leaf(op);
    } finally {
      ctx.where = prevWhere;
      ctx.mask = prevMask;
    }
  }
  placeComponent(name, comp, op, trail, label2) {
    if (this.depth > 16) {
      this.ctx.error(`component "${name}" nests too deeply (recursive components?).`);
      return;
    }
    this.depth++;
    try {
      this.transformed(op, Transform.translate(...op.at), () => {
        comp.operations.forEach(
          (child, i) => this.run(child, `components.${name}.operations[${i}]`, [
            ...trail,
            `${label2} place ${name}`
          ])
        );
      });
    } finally {
      this.depth--;
    }
  }
  /** Apply mirror -> rotate -> translate, then repeat copies and symmetric copies. */
  transformed(op, translate, body) {
    let local = translate.compose(Transform.rotate(op.rotate ?? 0));
    if (op.mirror) local = local.compose(Transform.mirror(op.mirror));
    const variants = [Transform.IDENTITY];
    if (op.symmetry?.x !== void 0) variants.push(Transform.mirror("x", op.symmetry.x));
    if (op.symmetry?.z !== void 0) variants.push(Transform.mirror("z", op.symmetry.z));
    if (op.symmetry?.x !== void 0 && op.symmetry?.z !== void 0) {
      variants.push(
        Transform.mirror("x", op.symmetry.x).compose(Transform.mirror("z", op.symmetry.z))
      );
    }
    const count = op.repeat?.count ?? 1;
    const step = op.repeat?.offset ?? [0, 0, 0];
    for (const sym of variants) {
      for (let i = 0; i < count; i++) {
        let copy = sym.compose(Transform.translate(step[0] * i, step[1] * i, step[2] * i)).compose(local);
        if (op.ground) copy = this.onGround(copy, op.at?.[1] ?? 0);
        this.ctx.withTransform(copy, body);
      }
    }
  }
  /** Shift a copy so its origin stands `dy` above the ground under it. */
  onGround(copy, dy) {
    const world = this.ctx.transform.compose(copy);
    const g = this.ctx.groundAt(world.tx, world.tz);
    if (g === null) {
      this.ctx.warn("ground: true found no ground below; the copy kept its y.");
      return copy;
    }
    return Transform.translate(0, g + 1 + dy - world.ty, 0).compose(copy);
  }
  /** Local y that stands `dy` above the ground at local x/z (null when there is no ground). */
  groundY(x, z3, dy) {
    const [wx, , wz] = this.ctx.toWorld(x, 0, z3);
    const g = this.ctx.groundAt(wx, wz);
    return g === null ? null : g + 1 + dy - this.ctx.transform.ty;
  }
  leaf(op) {
    const ctx = this.ctx;
    if ((op.type === "tree" || op.type === "blocks") && op.ground) {
      let missing = 0;
      if (op.type === "tree") {
        const y = this.groundY(op.at[0], op.at[2], op.at[1]);
        if (y === null) missing++;
        tree(ctx, { ...op, at: [op.at[0], y ?? op.at[1], op.at[2]] });
      } else {
        const at = op.at.map(([x, y, z3]) => {
          const gy = this.groundY(x, z3, y);
          if (gy === null) missing++;
          return [x, gy ?? y, z3];
        });
        blocks(ctx, { ...op, at });
      }
      if (missing)
        ctx.warn(`ground: true found no ground under ${missing} position(s); they kept their y.`);
      return;
    }
    switch (op.type) {
      case "box":
        return box(ctx, op);
      case "line":
        return line(ctx, op);
      case "cylinder":
        return cylinder(ctx, op);
      case "cone":
        return cone(ctx, op);
      case "sphere":
        return sphere(ctx, op);
      case "dome":
        return dome(ctx, op);
      case "polygon":
        return polygon(ctx, op);
      case "roof":
        return roof(ctx, op);
      case "arch":
        return arch(ctx, op);
      case "blocks":
        return blocks(ctx, op);
      case "layers":
        return layers(ctx, op);
      case "terrain":
        ctx.groundProvs.add(ctx.prov);
        return terrain(ctx, op);
      case "flatten":
        return flatten(ctx, op);
      case "foundation":
        return foundation(ctx, op);
      case "path":
        return path(ctx, op);
      case "tree":
        return tree(ctx, op);
      case "scatter":
        return scatter(ctx, op, (name, at, rotate) => {
          const comp = ctx.components[name];
          if (comp) this.placeComponent(name, comp, { at, rotate }, [], ctx.where);
        });
      case "replace":
        return replace(ctx, op);
      case "script":
        return this.script(op.code, op.args ?? {});
    }
  }
  script(code, args) {
    const ctx = this.ctx;
    if (!ctx.scriptRunner) {
      ctx.error("script operations are not available in this environment.");
      return;
    }
    const rnd = makeRng(ctx.seed ^ hashString(code));
    const perlin = new Perlin(ctx.seed);
    const where = ctx.where;
    let logs = 0;
    const runOp = (raw) => {
      const parsed = operationSchema.safeParse(raw);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "op"}: ${i.message}`).join("; ");
        throw new Error(`invalid operation ${JSON.stringify(raw).slice(0, 120)}: ${msg}`);
      }
      const prevWhere = ctx.where;
      this.run(parsed.data, `${where} script`, []);
      ctx.where = prevWhere;
    };
    const shape = (type) => (params) => runOp({ ...params, type });
    const api = {
      args,
      globals: {
        SITE: ctx.siteBounds ? { min: ctx.siteBounds.min, max: ctx.siteBounds.max } : null
      },
      set: (x, y, z3, block) => {
        ctx.put(Math.round(x), Math.round(y), Math.round(z3), ctx.source(String(block)));
      },
      get: (x, y, z3) => {
        const id = ctx.get(Math.round(x), Math.round(y), Math.round(z3));
        return id === 0 ? null : ctx.palette.get(id).state;
      },
      op: runOp,
      box: (from, to, block, opts = {}) => runOp({ type: "box", from, to, block, ...opts }),
      line: (from, to, block, opts = {}) => runOp({ type: "line", from, to, block, ...opts }),
      cylinder: shape("cylinder"),
      cone: shape("cone"),
      sphere: shape("sphere"),
      dome: shape("dome"),
      polygon: shape("polygon"),
      roof: shape("roof"),
      arch: shape("arch"),
      tree: shape("tree"),
      layers: shape("layers"),
      terrain: shape("terrain"),
      scatter: shape("scatter"),
      replace: shape("replace"),
      place: (component, at, opts = {}) => runOp({ type: "place", component, at, ...opts }),
      rand: () => rnd(),
      randInt: (a, b) => a + Math.floor(rnd() * (b - a + 1)),
      pick: (list2) => list2[Math.floor(rnd() * list2.length)],
      chance: (p) => rnd() < p,
      ground: (x, z3) => {
        const [wx, , wz] = ctx.toWorld(Math.round(x), 0, Math.round(z3));
        const g = ctx.groundAt(wx, wz);
        return g === null ? null : g - ctx.transform.ty;
      },
      surface: (x, z3) => {
        const [wx, , wz] = ctx.toWorld(Math.round(x), 0, Math.round(z3));
        const g = ctx.surfaceAt(wx, wz);
        return g === null ? null : g - ctx.transform.ty;
      },
      water: (x, z3) => {
        const [wx, , wz] = ctx.toWorld(Math.round(x), 0, Math.round(z3));
        const g = ctx.waterAt(wx, wz);
        return g === null ? null : g - ctx.transform.ty;
      },
      flatten: shape("flatten"),
      foundation: shape("foundation"),
      path: shape("path"),
      noise: (x, y = 0, z3 = 0) => perlin.noise(x, y, z3),
      fbm: (x, y = 0, z3 = 0, octaves = 4) => perlin.fbm(x, y, z3, octaves),
      log: (...parts2) => {
        if (logs++ < 20) ctx.warnings.add(`${where} log: ${parts2.map(String).join(" ")}`);
      }
    };
    try {
      ctx.scriptRunner(code, api, this.scriptTimeoutMs);
    } catch (error) {
      if (error instanceof CompileLimitError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      ctx.error(`script failed: ${message}`);
    }
  }
};

// packages/block-compiler/src/nodeScriptRunner.ts
import vm from "node:vm";
var PRIMITIVE_CALLS = [
  "set",
  "get",
  "rand",
  "randInt",
  "chance",
  "noise",
  "fbm",
  "ground",
  "surface",
  "water"
];
function describe(thrown) {
  try {
    const message = thrown && typeof thrown === "object" && "message" in thrown ? thrown.message : thrown;
    return String(message);
  } catch {
    return "the script threw an unreadable error";
  }
}
var nodeScriptRunner = (code, api, timeoutMs) => {
  const FAIL = /* @__PURE__ */ Symbol("fail");
  const seen = {
    failure: null,
    limit: null
  };
  const bridge = (name, ...args) => {
    try {
      if (name === "__failure") return seen.failure?.message ?? "script error";
      const key = String(name);
      const fn = key === "args" ? void 0 : api[key];
      if (typeof fn !== "function") throw new Error(`${key} is not a function`);
      let values;
      if (PRIMITIVE_CALLS.includes(key)) {
        values = args.map((a, i) => key === "set" && i === 3 ? String(a) : Number(a));
      } else {
        const parsed = typeof args[0] === "string" ? JSON.parse(args[0]) : null;
        if (!Array.isArray(parsed)) throw new Error(`bad arguments for ${key}`);
        values = parsed;
      }
      const result = fn(...values);
      return result === null || typeof result !== "object" && typeof result !== "function" ? result : void 0;
    } catch (error) {
      if (error instanceof CompileLimitError) seen.limit ??= error;
      seen.failure = error instanceof Error ? error : new Error(describe(error));
      return FAIL;
    }
  };
  const context = vm.createContext(/* @__PURE__ */ Object.create(null), { microtaskMode: "afterEvaluate" });
  const install = vm.runInContext(
    `(function (bridge, FAIL, primitiveJson, namesJson, argsJson, globalsJson) {
      'use strict';
      const primitive = JSON.parse(primitiveJson);
      const call = (name, args) => {
        const value = primitive.includes(name)
          ? bridge(name, ...args)
          : bridge(name, JSON.stringify(args));
        if (value === FAIL) throw new Error(bridge('__failure'));
        return value;
      };
      for (const name of JSON.parse(namesJson)) {
        globalThis[name] = (...args) => call(name, args);
      }
      globalThis.set = (x, y, z, block) => call('set', [+x, +y, +z, String(block)]);
      globalThis.pick = (list) => list[Math.floor(globalThis.rand() * list.length)];
      globalThis.log = (...parts) => call('log', parts.map(String));
      globalThis.args = JSON.parse(argsJson);
      for (const [k, v] of Object.entries(JSON.parse(globalsJson))) globalThis[k] = v;
      delete globalThis.Atomics;
      delete globalThis.SharedArrayBuffer;
      delete globalThis.WebAssembly;
    })`,
    context
  );
  const names = Object.keys(api).filter(
    (k) => /^[A-Za-z_$][\w$]*$/.test(k) && typeof api[k] === "function"
  );
  install(
    bridge,
    FAIL,
    JSON.stringify(PRIMITIVE_CALLS),
    JSON.stringify(names),
    JSON.stringify(api.args ?? {}),
    JSON.stringify(api.globals ?? {})
  );
  context.__source = code;
  const outcome = (() => {
    try {
      return vm.runInContext(
        `(() => {
          const source = globalThis.__source;
          delete globalThis.__source;
          try {
            new Function("'use strict';\\n" + source)();
            return '';
          } catch (error) {
            try {
              return 'E' + (error && typeof error === 'object' && 'message' in error ? error.message : error);
            } catch {
              return 'Ethe script threw an unreadable error';
            }
          }
        })()`,
        context,
        { timeout: timeoutMs, filename: "build-script.js" }
      );
    } catch {
      return `Escript timed out after ${timeoutMs} ms`;
    }
  })();
  if (seen.limit) throw seen.limit;
  if (typeof outcome === "string" && outcome.startsWith("E")) {
    const message = outcome.slice(1);
    throw seen.failure?.message === message ? seen.failure : new Error(message);
  }
};

// packages/formats/src/materials.ts
var NOT_ITEMS = /^(air|cave_air|void_air|piston_head|moving_piston|fire|soul_fire|nether_portal|end_portal|end_gateway|bubble_column|frosted_ice)$/;
function itemFor(state) {
  const name = blockNameOf(state);
  if (NOT_ITEMS.test(name)) return null;
  const p = propsOf(state);
  if (p.half === "upper" && !name.endsWith("_stairs") && !name.endsWith("_trapdoor")) return null;
  if (p.part === "head") return null;
  if (name === "water")
    return p.level === "0" || p.level === void 0 ? ["water_bucket", 1] : null;
  if (name === "lava") return p.level === "0" || p.level === void 0 ? ["lava_bucket", 1] : null;
  if (name === "redstone_wire") return ["redstone", 1];
  if (name === "tripwire") return ["string", 1];
  if (name.startsWith("potted_")) return [name.slice(7), 1];
  let item = name.replace(/_wall_hanging_sign$/, "_hanging_sign").replace(/_wall_(sign|banner|torch|head|skull|fan)$/, "_$1").replace(/^wall_torch$/, "torch");
  if (item === "tall_seagrass") item = "seagrass";
  let count = 1;
  if (p.type === "double" && name.endsWith("_slab")) count = 2;
  if (p.candles) count = Number(p.candles);
  if (p.pickles) count = Number(p.pickles);
  if (p.eggs) count = Number(p.eggs);
  if (name === "snow" && p.layers) count = Number(p.layers);
  return [item, count];
}
function stackSizeOf(item) {
  if (/(_bed|^cake)$/.test(item) || item.endsWith("_bucket")) return 1;
  if (/(_sign|_hanging_sign|_banner)$/.test(item) || item === "egg" || item === "snowball")
    return 16;
  return 64;
}
function materialList(volume) {
  const totals = /* @__PURE__ */ new Map();
  for (const [state, n] of volume.counts()) {
    const it = itemFor(state);
    if (!it) continue;
    totals.set(it[0], (totals.get(it[0]) ?? 0) + it[1] * n);
  }
  return [...totals.entries()].map(([item, count]) => {
    const stackSize = stackSizeOf(item);
    return {
      item,
      count,
      stackSize,
      stacks: Math.floor(count / stackSize),
      remainder: count % stackSize,
      shulkers: Math.ceil(count / (stackSize * 27))
    };
  }).sort((a, b) => b.count - a.count);
}
function materialListCsv(items, displayName) {
  const lines = ["Item,Id,Count,Stacks,Remainder,Shulker boxes"];
  for (const m of items) {
    lines.push(
      `"${displayName(m.item)}",minecraft:${m.item},${m.count},${m.stacks},${m.remainder},${m.shulkers}`
    );
  }
  return `${lines.join("\n")}
`;
}

// packages/formats/src/snbt.ts
var TYPED_NUMBER = /^(-?\d+(?:\.\d+)?)([bslfdBSLFD])$/;
var BARE_KEY = /^[A-Za-z0-9._+-]+$/;
function quote(s) {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}
function jsonToSnbt(value) {
  if (typeof value === "boolean") return value ? "1b" : "0b";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "0";
    return Number.isInteger(value) ? String(value) : `${value}d`;
  }
  if (typeof value === "string") return TYPED_NUMBER.test(value) ? value : quote(value);
  if (Array.isArray(value)) {
    const kind = value[0];
    if (kind === "B;" || kind === "I;" || kind === "L;") {
      const suffix = kind === "B;" ? "b" : kind === "L;" ? "L" : "";
      const nums = value.slice(1).map((n) => `${String(n).replace(/[bBlL]$/, "")}${suffix}`);
      return `[${kind}${nums.join(",")}]`;
    }
    return `[${value.map(jsonToSnbt).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const parts2 = Object.entries(value).map(
      ([k, v]) => `${BARE_KEY.test(k) ? k : quote(k)}:${jsonToSnbt(v)}`
    );
    return `{${parts2.join(",")}}`;
  }
  return '""';
}

// packages/formats/src/zip.ts
import { deflateRawSync, inflateRawSync } from "node:zlib";
var CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 4294967295;
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 255] ^ c >>> 8;
  return (c ^ 4294967295) >>> 0;
}
function writeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = 0 << 9 | 1 << 5 | 1;
  for (const [path2, data] of files) {
    const name = Buffer.from(path2, "utf8");
    const deflated = deflateRawSync(data);
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(67324752, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(2048, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(33639248, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(2048, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(101010256, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// packages/formats/src/datapack.ts
var PACK_FORMATS = [
  [1519, 4, 0],
  [2225, 5, 0],
  [2578, 6, 0],
  [2724, 7, 0],
  [2860, 8, 0],
  [2975, 9, 0],
  [3105, 10, 0],
  [3337, 12, 0],
  [3463, 15, 0],
  [3578, 18, 0],
  [3698, 26, 0],
  [3837, 41, 0],
  [3953, 48, 0],
  [4080, 57, 0],
  [4189, 61, 0],
  [4325, 71, 0],
  [4435, 80, 0],
  [4438, 81, 0],
  [4554, 88, 0],
  [4671, 94, 1],
  [4786, 101, 1],
  [4903, 107, 1],
  [5023, 121, 0]
];
function packFormatFor(dataVersion) {
  let best = PACK_FORMATS[0];
  for (const row of PACK_FORMATS) if (row[0] <= dataVersion) best = row;
  return { major: best[1], minor: best[2] };
}
function datapacksAvailable(version) {
  return !version.legacy && (version.dataVersion ?? 0) >= 1519;
}
var MAX_FILL = 32768;
var BLOCKS_PER_TICK = 65536;
var COMMANDS_PER_TICK = 2e3;
function passOf(state) {
  const c = terrainClass(blockNameOf(state));
  if (c === "air") return "remove";
  if (c === "liquid") return "liquid";
  if (c === "detail") return "detail";
  return "solid";
}
function boxes(cells) {
  if (!cells.length) return [];
  let x0 = Infinity;
  let y0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let z1 = -Infinity;
  for (const c of cells) {
    x0 = Math.min(x0, c.x);
    y0 = Math.min(y0, c.y);
    z0 = Math.min(z0, c.z);
    x1 = Math.max(x1, c.x);
    z1 = Math.max(z1, c.z);
  }
  const sx = x1 - x0 + 3;
  const sz = z1 - z0 + 3;
  const key = (x, y, z3) => x - x0 + 1 + sx * (z3 - z0 + 1 + sz * (y - y0 + 1));
  const map = /* @__PURE__ */ new Map();
  for (const c of cells) map.set(key(c.x, c.y, c.z), c);
  const done = /* @__PURE__ */ new Set();
  const sorted = [...cells].sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  const same = (x, y, z3, state) => {
    const k = key(x, y, z3);
    const c = map.get(k);
    return !!c && !c.nbt && c.state === state && !done.has(k);
  };
  const out = [];
  for (const c of sorted) {
    const k = key(c.x, c.y, c.z);
    if (done.has(k)) continue;
    if (c.nbt) {
      done.add(k);
      out.push({
        x0: c.x,
        y0: c.y,
        z0: c.z,
        x1: c.x,
        y1: c.y,
        z1: c.z,
        state: c.state,
        nbt: c.nbt
      });
      continue;
    }
    let bx = c.x;
    while (bx - c.x + 1 < MAX_FILL && same(bx + 1, c.y, c.z, c.state)) bx++;
    const w = bx - c.x + 1;
    let bz = c.z;
    rows: while ((bz - c.z + 2) * w <= MAX_FILL) {
      for (let x = c.x; x <= bx; x++) if (!same(x, c.y, bz + 1, c.state)) break rows;
      bz++;
    }
    const area = w * (bz - c.z + 1);
    let by = c.y;
    layers: while ((by - c.y + 2) * area <= MAX_FILL) {
      for (let z3 = c.z; z3 <= bz; z3++)
        for (let x = c.x; x <= bx; x++) if (!same(x, by + 1, z3, c.state)) break layers;
      by++;
    }
    for (let y = c.y; y <= by; y++)
      for (let z3 = c.z; z3 <= bz; z3++) for (let x = c.x; x <= bx; x++) done.add(key(x, y, z3));
    out.push({ x0: c.x, y0: c.y, z0: c.z, x1: bx, y1: by, z1: bz, state: c.state });
  }
  return out;
}
var absolute = (v) => String(v);
var relative = (v) => v === 0 ? "~" : `~${v}`;
function command(b, c) {
  const state = b.nbt ? `${b.state}${jsonToSnbt(b.nbt)}` : b.state;
  if (b.x0 === b.x1 && b.y0 === b.y1 && b.z0 === b.z1)
    return `setblock ${c(b.x0)} ${c(b.y0)} ${c(b.z0)} ${state}`;
  return `fill ${c(b.x0)} ${c(b.y0)} ${c(b.z0)} ${c(b.x1)} ${c(b.y1)} ${c(b.z1)} ${state}`;
}
function orderedCommands(cells, coord) {
  const byPass = { remove: [], solid: [], detail: [], liquid: [] };
  for (const c of cells) byPass[passOf(c.state)].push(c);
  const out = [];
  const emit = (list2) => {
    for (const b of list2)
      out.push({
        cmd: command(b, coord),
        blocks: (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1) * (b.z1 - b.z0 + 1)
      });
  };
  emit(boxes(byPass.remove).sort((a, b) => b.y1 - a.y1));
  emit(boxes(byPass.solid).sort((a, b) => a.y0 - b.y0));
  emit(boxes(byPass.detail).sort((a, b) => a.y0 - b.y0));
  emit(boxes(byPass.liquid).sort((a, b) => a.y0 - b.y0));
  return out;
}
function slug(name) {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "build";
}
function forceloadRects(changes, relativeToPlayer) {
  let x0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let z1 = -Infinity;
  for (const c of changes) {
    x0 = Math.min(x0, c.pos[0]);
    x1 = Math.max(x1, c.pos[0]);
    z0 = Math.min(z0, c.pos[2]);
    z1 = Math.max(z1, c.pos[2]);
  }
  const out = [];
  if (relativeToPlayer) {
    for (let x = x0; x <= x1; x += 240)
      for (let z3 = z0; z3 <= z1; z3 += 240)
        out.push([x, z3, Math.min(x + 239, x1), Math.min(z3 + 239, z1)]);
    return out;
  }
  for (let cx = x0 >> 4; cx <= x1 >> 4; cx += 16)
    for (let cz = z0 >> 4; cz <= z1 >> 4; cz += 16)
      out.push([
        cx * 16,
        cz * 16,
        Math.min(cx + 15, x1 >> 4) * 16 + 15,
        Math.min(cz + 15, z1 >> 4) * 16 + 15
      ]);
  return out;
}
function datapackChangesFromVolume(volume, anchor) {
  const nbt = new Map(
    volume.blockEntities.map((be) => [`${be.pos[0]},${be.pos[1]},${be.pos[2]}`, be.data])
  );
  const out = [];
  let i = 0;
  for (let y = 0; y < volume.sizeY; y++)
    for (let z3 = 0; z3 < volume.sizeZ; z3++)
      for (let x = 0; x < volume.sizeX; x++, i++) {
        const id = volume.data[i];
        if (id === 0) continue;
        const data = nbt.get(`${x},${y},${z3}`);
        out.push({
          pos: [x - anchor[0], y - anchor[1], z3 - anchor[2]],
          state: volume.palette[id],
          ...data ? { nbt: data } : {},
          before: "minecraft:air"
        });
      }
  return out;
}
function writeDatapack(input) {
  const { version } = input;
  if (!datapacksAvailable(version))
    throw new Error("Data packs need Minecraft 1.13 or newer; use a .schematic with WorldEdit.");
  const dv = version.dataVersion ?? 0;
  const pack = packFormatFor(dv);
  const singular = dv >= 3953;
  const forceload = dv >= 1952;
  const next = (fn, ticks) => forceload ? `schedule function ${fn} ${ticks}t` : `function ${fn}`;
  const id = (input.id ? slug(input.id) : slug(input.name)) || "build";
  const ns = "vibeschem";
  const fnDir = `data/${ns}/${singular ? "function" : "functions"}/${id}`;
  const fnId = `${ns}:${id}`;
  const here = input.place.kind === "here";
  const tag = `vibeschem_${id}`;
  const markerType = dv >= 2724 ? "minecraft:marker" : "minecraft:armor_stand";
  const marker = `@e[type=${markerType},tag=${tag},limit=1]`;
  const prefix = input.place.kind === "here" ? `execute at ${marker} run ` : input.place.dimension === "minecraft:overworld" ? "" : `execute in ${input.place.dimension} run `;
  const coord = here ? relative : absolute;
  const warnings = [];
  const files = /* @__PURE__ */ new Map();
  const put = (path2, lines) => files.set(path2, Buffer.from(`${lines.join("\n")}
`, "utf8"));
  const say = (text2, color = "gold") => `tellraw @a ${JSON.stringify({ text: `[VibeSchem] ${text2}`, color })}`;
  const rects = forceloadRects(input.changes, input.place.kind === "here");
  let totalCommands = 0;
  let totalTicks = 0;
  const program = (kind) => {
    const cells = input.changes.map(
      (c) => kind === "build" ? {
        x: c.pos[0],
        y: c.pos[1],
        z: c.pos[2],
        state: c.state,
        ...c.nbt ? { nbt: c.nbt } : {}
      } : {
        x: c.pos[0],
        y: c.pos[1],
        z: c.pos[2],
        state: c.before,
        ...c.beforeNbt ? { nbt: c.beforeNbt } : {}
      }
    );
    const cmds = orderedCommands(cells, coord);
    const parts2 = [];
    let cur = [];
    let blocks2 = 0;
    for (const c of cmds) {
      if (cur.length && (blocks2 + c.blocks > BLOCKS_PER_TICK || cur.length >= COMMANDS_PER_TICK)) {
        parts2.push(cur);
        cur = [];
        blocks2 = 0;
      }
      cur.push(prefix + c.cmd);
      blocks2 += c.blocks;
    }
    if (cur.length) parts2.push(cur);
    const label2 = kind === "build" ? input.name : `${input.name} (undo)`;
    const start = [
      `# ${kind === "build" ? "Builds" : "Undoes"} "${input.name}" \u2014 made with VibeSchem`
    ];
    if (here && kind === "build") {
      start.push(
        `kill @e[type=${markerType},tag=${tag}]`,
        `execute align xyz positioned ~0.5 ~ ~0.5 run summon ${markerType} ~ ~ ~ ${markerType === "minecraft:marker" ? `{Tags:["${tag}"]}` : `{Tags:["${tag}"],Marker:1b,Invisible:1b,NoGravity:1b,Invulnerable:1b}`}`
      );
    }
    if (here && kind === "undo")
      start.push(
        `execute unless entity ${marker} run ${say("Nothing to undo: build it first with /function " + fnId + "/build.", "red")}`
      );
    start.push(
      say(`${kind === "build" ? "Building" : "Undoing"} ${label2}: ${input.changes.length} blocks\u2026`)
    );
    if (forceload)
      for (const [ax, az, bx, bz] of rects)
        start.push(`${prefix}forceload add ${coord(ax)} ${coord(az)} ${coord(bx)} ${coord(bz)}`);
    start.push(next(`${fnId}/${kind}_1`, 5));
    put(`${fnDir}/${kind}.mcfunction`, start);
    parts2.forEach((lines, i) => {
      const n = i + 1;
      const body = [...lines];
      if (n < parts2.length) {
        if (parts2.length > 4 && n % Math.max(1, Math.floor(parts2.length / 10)) === 0)
          body.push(
            `title @a actionbar ${JSON.stringify({ text: `VibeSchem ${Math.round(n / parts2.length * 100)}%`, color: "gold" })}`
          );
        body.push(next(`${fnId}/${kind}_${n + 1}`, 1));
      } else {
        if (forceload)
          for (const [ax, az, bx, bz] of rects)
            body.push(
              `${prefix}forceload remove ${coord(ax)} ${coord(az)} ${coord(bx)} ${coord(bz)}`
            );
        body.push(say(kind === "build" ? `Done: ${label2}.` : `Undone: ${input.name}.`, "green"));
        if (here && kind === "undo") body.push(`kill @e[type=${markerType},tag=${tag}]`);
      }
      put(`${fnDir}/${kind}_${n}.mcfunction`, body);
    });
    if (!parts2.length) put(`${fnDir}/${kind}_1.mcfunction`, [say("Nothing to change.", "gray")]);
    totalCommands += cmds.length;
    totalTicks = Math.max(totalTicks, parts2.length);
  };
  program("build");
  program("undo");
  if (input.place.kind === "world") {
    const [cx, cy, cz] = input.place.center;
    put(`${fnDir}/tp.mcfunction`, [`${prefix}tp @s ${cx} ${cy} ${cz}`]);
  }
  const description = `VibeSchem: ${input.name} \u2014 /function ${fnId}/build (undo: /function ${fnId}/undo)`;
  const meta = { description };
  if (pack.major >= 82) {
    meta.min_format = [pack.major, pack.minor];
    meta.max_format = [pack.major, pack.minor];
  } else {
    meta.pack_format = pack.major;
  }
  files.set("pack.mcmeta", Buffer.from(`${JSON.stringify({ pack: meta }, null, 2)}
`, "utf8"));
  files.set(
    "README.txt",
    Buffer.from(
      [
        `"${input.name}" as a vanilla data pack (no mods needed), made with VibeSchem.`,
        "",
        `1. Put this folder (or the .zip) in your world's "datapacks" folder.`,
        `2. In the world (cheats on, or Open to LAN > Allow Cheats) type: /reload`,
        here ? `3. Stand where it should go (that spot is the paste point) and type: /function ${fnId}/build` : `3. Stand near the build area and type: /function ${fnId}/build`,
        here ? `   Remove it again: /function ${fnId}/undo` : `   Undo it any time (puts back what was there): /function ${fnId}/undo`,
        ...here ? [] : [`   Go there: /function ${fnId}/tp`],
        "",
        `${input.changes.length} blocks, ${totalCommands} commands over ${totalTicks} ticks.`,
        "Back up your world first if it matters to you.",
        ""
      ].join("\n"),
      "utf8"
    )
  );
  if (!forceload) {
    warnings.push(
      "Minecraft 1.13 has no /forceload: stand in the middle of the area so every chunk is loaded."
    );
    if (totalCommands > 6e4)
      warnings.push(
        "Over 60000 commands in one tick: raise the maxCommandChainLength game rule first."
      );
  } else if (rects.length > 8)
    warnings.push("The area spans many chunks: the pack force-loads them while it builds.");
  return {
    files,
    zip: writeZip(files),
    folder: `vibeschem_${id}`,
    functionId: fnId,
    commands: totalCommands,
    ticks: totalTicks,
    warnings
  };
}

// packages/formats/src/writers.ts
import { gzipSync } from "node:zlib";

// packages/formats/src/nbt.ts
var IDS = {
  byte: 1,
  short: 2,
  int: 3,
  long: 4,
  float: 5,
  double: 6,
  byteArray: 7,
  string: 8,
  list: 9,
  compound: 10,
  intArray: 11,
  longArray: 12
};
var byte = (v) => ({ t: "byte", v });
var short = (v) => ({ t: "short", v });
var int = (v) => ({ t: "int", v });
var long = (v) => ({ t: "long", v: BigInt(v) });
var double = (v) => ({ t: "double", v });
var str = (v) => ({ t: "string", v });
var compound = (v) => ({ t: "compound", v });
var list = (elem, v) => ({ t: "list", elem, v });
var intArray = (v) => ({ t: "intArray", v });
var byteArray = (v) => ({ t: "byteArray", v });
function encodeModifiedUtf8(s) {
  let ascii = true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0 || c > 127) {
      ascii = false;
      break;
    }
  }
  if (ascii) return Buffer.from(s, "latin1");
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0 && c <= 127) out.push(c);
    else if (c <= 2047) out.push(192 | c >> 6, 128 | c & 63);
    else out.push(224 | c >> 12, 128 | c >> 6 & 63, 128 | c & 63);
  }
  return Buffer.from(out);
}
var Writer = class {
  buf = Buffer.allocUnsafe(1 << 16);
  pos = 0;
  ensure(n) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = Buffer.allocUnsafe(size);
    this.buf.copy(next, 0, 0, this.pos);
    this.buf = next;
  }
  u8(v) {
    this.ensure(1);
    this.buf.writeUInt8(v & 255, this.pos++);
  }
  i8(v) {
    this.ensure(1);
    this.buf.writeInt8(v, this.pos++);
  }
  i16(v) {
    this.ensure(2);
    this.buf.writeInt16BE(v, this.pos);
    this.pos += 2;
  }
  u16(v) {
    this.ensure(2);
    this.buf.writeUInt16BE(v, this.pos);
    this.pos += 2;
  }
  i32(v) {
    this.ensure(4);
    this.buf.writeInt32BE(v | 0, this.pos);
    this.pos += 4;
  }
  u32(v) {
    this.ensure(4);
    this.buf.writeUInt32BE(v >>> 0, this.pos);
    this.pos += 4;
  }
  i64(v) {
    this.ensure(8);
    this.buf.writeBigInt64BE(BigInt.asIntN(64, v), this.pos);
    this.pos += 8;
  }
  f32(v) {
    this.ensure(4);
    this.buf.writeFloatBE(v, this.pos);
    this.pos += 4;
  }
  f64(v) {
    this.ensure(8);
    this.buf.writeDoubleBE(v, this.pos);
    this.pos += 8;
  }
  bytes(v) {
    this.ensure(v.length);
    this.buf.set(new Uint8Array(v.buffer, v.byteOffset, v.length), this.pos);
    this.pos += v.length;
  }
  string(s) {
    const b = encodeModifiedUtf8(s);
    if (b.length > 65535) throw new Error("An NBT string is longer than 65535 bytes.");
    this.u16(b.length);
    this.bytes(b);
  }
  result() {
    return this.buf.subarray(0, this.pos);
  }
};
function payload(w, tag) {
  switch (tag.t) {
    case "byte":
      return w.i8(tag.v);
    case "short":
      return w.i16(tag.v);
    case "int":
      return w.i32(tag.v);
    case "long":
      return w.i64(tag.v);
    case "float":
      return w.f32(tag.v);
    case "double":
      return w.f64(tag.v);
    case "string":
      return w.string(tag.v);
    case "byteArray":
      w.i32(tag.v.length);
      return w.bytes(tag.v);
    case "intArray":
      w.i32(tag.v.length);
      for (let i = 0; i < tag.v.length; i++) w.i32(tag.v[i]);
      return;
    case "longArray": {
      const n = tag.words.length >> 1;
      w.i32(n);
      for (let i = 0; i < n; i++) {
        w.u32(tag.words[2 * i + 1]);
        w.u32(tag.words[2 * i]);
      }
      return;
    }
    case "list":
      w.u8(IDS[tag.elem]);
      w.i32(tag.v.length);
      for (const item of tag.v) payload(w, item);
      return;
    case "compound":
      for (const [name, child] of Object.entries(tag.v)) {
        w.u8(IDS[child.t]);
        w.string(name);
        payload(w, child);
      }
      w.u8(0);
      return;
  }
}
function writeNbt(rootName, root) {
  const w = new Writer();
  w.u8(IDS.compound);
  w.string(rootName);
  payload(w, compound(root));
  return w.result();
}
var TYPED_NUMBER2 = /^(-?\d+(?:\.\d+)?)([bslfdBSLFD])$/;
function jsonToTag(value) {
  if (typeof value === "boolean") return byte(value ? 1 : 0);
  if (typeof value === "number") return Number.isInteger(value) ? int(value) : double(value);
  if (typeof value === "string") {
    const m = TYPED_NUMBER2.exec(value);
    if (m) {
      const n = Number(m[1]);
      switch (m[2].toLowerCase()) {
        case "b":
          return byte(n);
        case "s":
          return short(n);
        case "l":
          return long(BigInt(Math.trunc(n)));
        case "f":
          return { t: "float", v: n };
        default:
          return double(n);
      }
    }
    return str(value);
  }
  if (Array.isArray(value)) {
    const kind = value[0];
    if (kind === "B;" || kind === "I;" || kind === "L;") {
      const nums = value.slice(1);
      if (kind === "B;") return byteArray(Int8Array.from(nums.map((n) => Number(n))));
      if (kind === "I;") return intArray(nums.map((n) => Number(n)));
      const words = new Uint32Array(nums.length * 2);
      nums.forEach((n, i) => {
        const v = BigInt.asUintN(64, BigInt(String(n).replace(/[lL]$/, "")));
        words[2 * i] = Number(v & 0xffffffffn);
        words[2 * i + 1] = Number(v >> 32n);
      });
      return { t: "longArray", words };
    }
    const items = value.map(jsonToTag);
    return list(items[0]?.t ?? "compound", items);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = jsonToTag(v);
    return compound(out);
  }
  return str("");
}

// packages/formats/src/writers.ts
var AUTHOR = "VibeSchem";
function dataVersionOf(v) {
  return v.dataVersion ?? 1343;
}
function varintBlockData(data) {
  let size = 0;
  for (let i = 0; i < data.length; i++)
    size += data[i] < 128 ? 1 : data[i] < 16384 ? 2 : 3;
  const out = new Uint8Array(size);
  let p = 0;
  for (let i = 0; i < data.length; i++) {
    let v = data[i];
    while (v >= 128) {
      out[p++] = v & 127 | 128;
      v >>>= 7;
    }
    out[p++] = v;
  }
  return out;
}
function spongePalette(volume) {
  const out = {};
  volume.palette.forEach((state, i) => {
    out[state] = int(i);
  });
  return out;
}
function checkSize(volume) {
  if (volume.sizeX > 65535 || volume.sizeY > 65535 || volume.sizeZ > 65535) {
    throw new Error("Schematic dimensions must be at most 65535 per axis.");
  }
}
function writeSpongeV2(input) {
  const { volume, anchor } = input;
  checkSize(volume);
  const blockEntities = volume.blockEntities.map((be) => {
    const data = jsonToTag(be.data);
    return compound({
      Id: str(be.id),
      Pos: intArray(be.pos),
      ...data.t === "compound" ? data.v : {}
    });
  });
  const root = {
    Version: int(2),
    DataVersion: int(dataVersionOf(input.version)),
    Metadata: compound({
      Name: str(input.name),
      Author: str(input.author ?? AUTHOR),
      Date: long(Date.now()),
      WEOffsetX: int(-anchor[0]),
      WEOffsetY: int(-anchor[1]),
      WEOffsetZ: int(-anchor[2])
    }),
    Width: short(volume.sizeX << 16 >> 16),
    Height: short(volume.sizeY << 16 >> 16),
    Length: short(volume.sizeZ << 16 >> 16),
    Offset: intArray(input.worldMin ?? [0, 0, 0]),
    PaletteMax: int(volume.palette.length),
    Palette: compound(spongePalette(volume)),
    BlockData: byteArray(varintBlockData(volume.data)),
    BlockEntities: list("compound", blockEntities)
  };
  return { buffer: gzipSync(writeNbt("Schematic", root)), warnings: [] };
}
function writeSpongeV3(input) {
  const { volume, anchor } = input;
  checkSize(volume);
  const blockEntities = volume.blockEntities.map(
    (be) => compound({ Id: str(be.id), Pos: intArray(be.pos), Data: jsonToTag(be.data) })
  );
  const schematic = {
    Version: int(3),
    DataVersion: int(dataVersionOf(input.version)),
    Metadata: compound({
      Name: str(input.name),
      Author: str(input.author ?? AUTHOR),
      Date: long(Date.now()),
      WorldEdit: compound({
        Origin: intArray(
          input.worldMin ? [
            input.worldMin[0] + anchor[0],
            input.worldMin[1] + anchor[1],
            input.worldMin[2] + anchor[2]
          ] : [0, 0, 0]
        )
      })
    }),
    Width: short(volume.sizeX << 16 >> 16),
    Height: short(volume.sizeY << 16 >> 16),
    Length: short(volume.sizeZ << 16 >> 16),
    Offset: intArray([-anchor[0], -anchor[1], -anchor[2]]),
    Blocks: compound({
      Palette: compound(spongePalette(volume)),
      Data: byteArray(varintBlockData(volume.data)),
      BlockEntities: list("compound", blockEntities)
    })
  };
  return { buffer: gzipSync(writeNbt("", { Schematic: compound(schematic) })), warnings: [] };
}
function legacyTileId(name, version) {
  if (version.dataVersion !== null && version.dataVersion >= 819) return `minecraft:${name}`;
  const map = {
    chest: "Chest",
    trapped_chest: "Chest",
    furnace: "Furnace",
    sign: "Sign",
    wall_sign: "Sign",
    hopper: "Hopper",
    dispenser: "Trap",
    dropper: "Dropper",
    beacon: "Beacon",
    skull: "Skull",
    flower_pot: "FlowerPot",
    banner: "Banner"
  };
  return map[name] ?? name;
}
function writeMcEdit(input) {
  const { volume, anchor } = input;
  if (volume.sizeX > 32767 || volume.sizeY > 32767 || volume.sizeZ > 32767) {
    throw new Error("Legacy .schematic dimensions must be at most 32767 per axis.");
  }
  const ids = new Int32Array(volume.palette.length);
  const metas = new Int32Array(volume.palette.length);
  const unmapped = /* @__PURE__ */ new Set();
  volume.palette.forEach((state, i) => {
    if (i === 0) return;
    const legacy = toLegacyIdMeta(state);
    if (!legacy) {
      unmapped.add(blockNameOf(state));
      return;
    }
    ids[i] = legacy.id;
    metas[i] = legacy.meta;
  });
  const n = volume.data.length;
  const blocks2 = new Uint8Array(n);
  const data = new Uint8Array(n);
  let add = null;
  for (let i = 0; i < n; i++) {
    const p = volume.data[i];
    const id = ids[p];
    blocks2[i] = id & 255;
    data[i] = metas[p] & 15;
    if (id > 255) {
      add ??= new Uint8Array((n >> 1) + 1);
      const hi = id >> 8 & 15;
      const j = i >> 1;
      add[j] = (i & 1) === 0 ? add[j] & 240 | hi : add[j] & 15 | hi << 4;
    }
  }
  const tiles = volume.blockEntities.map((be) => {
    const d = jsonToTag(be.data);
    return compound({
      ...d.t === "compound" ? d.v : {},
      id: str(legacyTileId(blockNameOf(be.id), input.version)),
      x: int(be.pos[0]),
      y: int(be.pos[1]),
      z: int(be.pos[2])
    });
  });
  const root = {
    Width: short(volume.sizeX),
    Height: short(volume.sizeY),
    Length: short(volume.sizeZ),
    Materials: str("Alpha"),
    Blocks: byteArray(blocks2),
    Data: byteArray(data),
    ...add ? { AddBlocks: byteArray(add) } : {},
    TileEntities: list("compound", tiles),
    Entities: list("compound", []),
    WEOriginX: int(input.worldMin?.[0] ?? 0),
    WEOriginY: int(input.worldMin?.[1] ?? 0),
    WEOriginZ: int(input.worldMin?.[2] ?? 0),
    WEOffsetX: int(-anchor[0]),
    WEOffsetY: int(-anchor[1]),
    WEOffsetZ: int(-anchor[2])
  };
  const warnings = unmapped.size ? [`No pre-1.13 equivalent for: ${[...unmapped].join(", ")} (left as air).`] : [];
  return { buffer: gzipSync(writeNbt("Schematic", root)), warnings };
}
function stateCompound(state) {
  const props = propsOf(state);
  const name = state.includes("[") ? state.slice(0, state.indexOf("[")) : state;
  const p = {};
  for (const [k, v] of Object.entries(props)) p[k] = str(v);
  return compound(
    Object.keys(p).length ? { Name: str(name), Properties: compound(p) } : { Name: str(name) }
  );
}
function litematicVersion(dataVersion) {
  if (dataVersion >= 3837) return 7;
  if (dataVersion >= 2860) return 6;
  return 5;
}
function writeLitematic(input) {
  const { volume } = input;
  const dv = dataVersionOf(input.version);
  const paletteSize = volume.palette.length;
  const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, paletteSize))));
  const total = volume.data.length;
  const longs = Math.ceil(total * bits / 64);
  const words = new Uint32Array(longs * 2);
  for (let i = 0; i < total; i++) {
    const v = volume.data[i];
    const bit2 = i * bits;
    const w = bit2 >>> 5;
    const off = bit2 & 31;
    words[w] = (words[w] | v << off) >>> 0;
    if (off + bits > 32) words[w + 1] = (words[w + 1] | v >>> 32 - off) >>> 0;
  }
  let nonAir = 0;
  for (let i = 0; i < total; i++) if (volume.data[i] !== 0) nonAir++;
  const xyz = (x, y, z3) => compound({ x: int(x), y: int(y), z: int(z3) });
  const now = Date.now();
  const tiles = volume.blockEntities.map((be) => {
    const d = jsonToTag(be.data);
    return compound({
      ...d.t === "compound" ? d.v : {},
      id: str(be.id),
      x: int(be.pos[0]),
      y: int(be.pos[1]),
      z: int(be.pos[2])
    });
  });
  const region = compound({
    Position: xyz(0, 0, 0),
    Size: xyz(volume.sizeX, volume.sizeY, volume.sizeZ),
    BlockStatePalette: list("compound", volume.palette.map(stateCompound)),
    BlockStates: { t: "longArray", words },
    TileEntities: list("compound", tiles),
    Entities: list("compound", []),
    PendingBlockTicks: list("compound", []),
    PendingFluidTicks: list("compound", [])
  });
  const root = {
    MinecraftDataVersion: int(dv),
    Version: int(litematicVersion(dv)),
    SubVersion: int(1),
    Metadata: compound({
      Name: str(input.name),
      Author: str(input.author ?? AUTHOR),
      Description: str(input.description ?? ""),
      RegionCount: int(1),
      TotalVolume: int(total),
      TotalBlocks: int(nonAir),
      TimeCreated: long(now),
      TimeModified: long(now),
      EnclosingSize: xyz(volume.sizeX, volume.sizeY, volume.sizeZ)
    }),
    Regions: compound({ [input.name || "Build"]: region })
  };
  return { buffer: gzipSync(writeNbt("", root)), warnings: [] };
}
var STRUCTURE_BLOCK_LIMIT = 48;
function writeStructure(input) {
  const { volume, mask: mask2 } = input;
  const blocks2 = [];
  const beByIndex = new Map(volume.blockEntities.map((be) => [volume.index(...be.pos), be]));
  const remap = new Int32Array(volume.palette.length).fill(-1);
  const palette = [];
  const idOf = (p) => {
    if (remap[p] === -1) remap[p] = palette.push(volume.palette[p]) - 1;
    return remap[p];
  };
  if (!mask2) volume.palette.forEach((_, p) => idOf(p));
  let i = 0;
  for (let y = 0; y < volume.sizeY; y++) {
    for (let z3 = 0; z3 < volume.sizeZ; z3++) {
      for (let x = 0; x < volume.sizeX; x++, i++) {
        if (mask2 && !mask2[i]) continue;
        const be = beByIndex.get(i);
        const entry = {
          state: int(idOf(volume.data[i])),
          pos: list("int", [int(x), int(y), int(z3)])
        };
        if (be) {
          const d = jsonToTag(be.data);
          entry.nbt = compound({ ...d.t === "compound" ? d.v : {}, id: str(be.id) });
        }
        blocks2.push(compound(entry));
      }
    }
  }
  const root = {
    DataVersion: int(dataVersionOf(input.version)),
    size: list("int", [int(volume.sizeX), int(volume.sizeY), int(volume.sizeZ)]),
    palette: list("compound", palette.map(stateCompound)),
    blocks: list("compound", blocks2),
    entities: list("compound", [])
  };
  const warnings = [];
  if (Math.max(volume.sizeX, volume.sizeY, volume.sizeZ) > STRUCTURE_BLOCK_LIMIT) {
    warnings.push(
      `Larger than ${STRUCTURE_BLOCK_LIMIT} blocks on a side: a structure block can't load it; use /place template (1.19+).`
    );
  }
  return { buffer: gzipSync(writeNbt("", root)), warnings };
}

// packages/formats/src/nbtRead.ts
import { gunzipSync, inflateSync } from "node:zlib";
var TYPES = [
  null,
  "byte",
  "short",
  "int",
  "long",
  "float",
  "double",
  "byteArray",
  "string",
  "list",
  "compound",
  "intArray",
  "longArray"
];
function decodeModifiedUtf8(buf, start, end) {
  let ascii = true;
  for (let i2 = start; i2 < end; i2++) {
    if (buf[i2] & 128) {
      ascii = false;
      break;
    }
  }
  if (ascii) return buf.toString("latin1", start, end);
  const units = [];
  let i = start;
  while (i < end) {
    const a = buf[i++];
    if (a < 128) units.push(a);
    else if ((a & 224) === 192 && i < end) {
      units.push((a & 31) << 6 | buf[i++] & 63);
    } else if ((a & 240) === 224 && i + 1 < end) {
      const b = buf[i++];
      const c = buf[i++];
      units.push((a & 15) << 12 | (b & 63) << 6 | c & 63);
    } else if ((a & 248) === 240 && i + 2 < end) {
      const cp2 = (a & 7) << 18 | (buf[i] & 63) << 12 | (buf[i + 1] & 63) << 6 | buf[i + 2] & 63;
      i += 3;
      const v = cp2 - 65536;
      units.push(55296 + (v >> 10), 56320 + (v & 1023));
    } else units.push(65533);
  }
  let s = "";
  for (let k = 0; k < units.length; k += 8192)
    s += String.fromCharCode(...units.slice(k, k + 8192));
  return s;
}
var Reader = class {
  constructor(buf) {
    this.buf = buf;
  }
  buf;
  pos = 0;
  need(n) {
    if (this.pos + n > this.buf.length) throw new Error("The NBT data ends too early.");
  }
  u8() {
    this.need(1);
    return this.buf.readUInt8(this.pos++);
  }
  i8() {
    this.need(1);
    return this.buf.readInt8(this.pos++);
  }
  i16() {
    this.need(2);
    const v = this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  i32() {
    this.need(4);
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  string() {
    const n = this.u16();
    this.need(n);
    const s = decodeModifiedUtf8(this.buf, this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
  payload(type, depth) {
    if (depth > 512) throw new Error("The NBT data nests too deeply.");
    const b = this.buf;
    switch (type) {
      case "byte":
        return { t: "byte", v: this.i8() };
      case "short":
        return { t: "short", v: this.i16() };
      case "int":
        return { t: "int", v: this.i32() };
      case "long": {
        this.need(8);
        const v = b.readBigInt64BE(this.pos);
        this.pos += 8;
        return { t: "long", v };
      }
      case "float": {
        this.need(4);
        const v = b.readFloatBE(this.pos);
        this.pos += 4;
        return { t: "float", v };
      }
      case "double": {
        this.need(8);
        const v = b.readDoubleBE(this.pos);
        this.pos += 8;
        return { t: "double", v };
      }
      case "string":
        return { t: "string", v: this.string() };
      case "byteArray": {
        const n = this.i32();
        this.need(n);
        const v = new Int8Array(n);
        v.set(new Int8Array(b.buffer, b.byteOffset + this.pos, n));
        this.pos += n;
        return { t: "byteArray", v };
      }
      case "intArray": {
        const n = this.i32();
        this.need(n * 4);
        const v = new Int32Array(n);
        for (let i = 0; i < n; i++) v[i] = b.readInt32BE(this.pos + i * 4);
        this.pos += n * 4;
        return { t: "intArray", v };
      }
      case "longArray": {
        const n = this.i32();
        this.need(n * 8);
        const words = new Uint32Array(n * 2);
        for (let i = 0; i < n; i++) {
          words[2 * i + 1] = b.readUInt32BE(this.pos + i * 8);
          words[2 * i] = b.readUInt32BE(this.pos + i * 8 + 4);
        }
        this.pos += n * 8;
        return { t: "longArray", words };
      }
      case "list": {
        const id = this.u8();
        const n = this.i32();
        const elem = TYPES[id] ?? "compound";
        const v = [];
        if (id !== 0) for (let i = 0; i < n; i++) v.push(this.payload(elem, depth + 1));
        return { t: "list", elem, v };
      }
      case "compound": {
        const v = {};
        for (; ; ) {
          const id = this.u8();
          if (id === 0) break;
          const type2 = TYPES[id];
          if (!type2) throw new Error(`Unknown NBT tag type ${id}.`);
          const name = this.string();
          v[name] = this.payload(type2, depth + 1);
        }
        return { t: "compound", v };
      }
    }
  }
};
function decompress(buf) {
  if (buf.length >= 2 && buf[0] === 31 && buf[1] === 139) return gunzipSync(buf);
  if (buf.length >= 2 && buf[0] === 120) return inflateSync(buf);
  return buf;
}
function readNbt(input) {
  const buf = decompress(input);
  const r = new Reader(buf);
  const type = r.u8();
  if (type !== 10) throw new Error("Not an NBT file (the root is not a compound).");
  const name = r.string();
  const root = r.payload("compound", 0);
  return { name, root: root.v };
}
function getCompound(c, key) {
  const t = c?.[key];
  return t?.t === "compound" ? t.v : void 0;
}
function getList(c, key) {
  const t = c?.[key];
  return t?.t === "list" ? t.v : [];
}
function getCompounds(c, key) {
  return getList(c, key).flatMap((t) => t.t === "compound" ? [t.v] : []);
}
function getNumber(c, key) {
  const t = c?.[key];
  if (!t) return void 0;
  if (t.t === "byte" || t.t === "short" || t.t === "int" || t.t === "float" || t.t === "double")
    return t.v;
  if (t.t === "long") return Number(t.v);
  return void 0;
}
function getString(c, key) {
  const t = c?.[key];
  return t?.t === "string" ? t.v : void 0;
}
function getInts(c, key) {
  const t = c?.[key];
  if (t?.t === "intArray") return Array.from(t.v);
  if (t?.t === "list") return t.v.map((x) => x.t === "int" ? x.v : 0);
  return void 0;
}
function tagToJson(tag) {
  switch (tag.t) {
    case "byte":
      return `${tag.v}b`;
    case "short":
      return `${tag.v}s`;
    case "int":
      return tag.v;
    case "long":
      return `${tag.v}L`;
    case "float":
      return `${tag.v}f`;
    case "double":
      return Number.isInteger(tag.v) ? `${tag.v}d` : tag.v;
    case "string":
      return tag.v;
    case "byteArray":
      return ["B;", ...Array.from(tag.v)];
    case "intArray":
      return ["I;", ...Array.from(tag.v)];
    case "longArray": {
      const out = ["L;"];
      for (let i = 0; i < tag.words.length; i += 2) {
        const v = BigInt.asIntN(
          64,
          BigInt(tag.words[i + 1]) << 32n | BigInt(tag.words[i])
        );
        out.push(`${v}`);
      }
      return out;
    }
    case "list":
      return tag.v.map(tagToJson);
    case "compound": {
      const out = {};
      for (const [k, v] of Object.entries(tag.v)) out[k] = tagToJson(v);
      return out;
    }
  }
}
function compoundToJson(c) {
  return tagToJson({ t: "compound", v: c });
}

// packages/formats/src/readers.ts
var AIR3 = "minecraft:air";
function canonicalState(name, props) {
  const n = name.includes(":") ? name : `minecraft:${name}`;
  const keys = Object.keys(props ?? {}).sort();
  return keys.length ? `${n}[${keys.map((k) => `${k}=${props?.[k]}`).join(",")}]` : n;
}
function canonicalFromString(state) {
  const br = state.indexOf("[");
  if (br < 0) return canonicalState(state);
  const props = {};
  for (const pair of state.slice(br + 1, state.lastIndexOf("]")).split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) props[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return canonicalState(state.slice(0, br), props);
}
function stateOfCompound(c) {
  const props = {};
  for (const [k, v] of Object.entries(getCompound(c, "Properties") ?? {}))
    if (v.t === "string") props[k] = v.v;
  return canonicalState(getString(c, "Name") ?? AIR3, props);
}
function readVarints(bytes, count) {
  const out = new Uint32Array(count);
  let p = 0;
  for (let i = 0; i < count; i++) {
    let v = 0;
    let shift = 0;
    for (; ; ) {
      if (p >= bytes.length) throw new Error("The block data ends too early.");
      const b = bytes[p++] & 255;
      v |= (b & 127) << shift;
      if ((b & 128) === 0) break;
      shift += 7;
      if (shift > 28) throw new Error("Malformed block data.");
    }
    out[i] = v;
  }
  return out;
}
function withAirFirst(palette, raw) {
  const out = [AIR3];
  const index2 = /* @__PURE__ */ new Map([[AIR3, 0]]);
  const remap = palette.map((s) => {
    const st = /^minecraft:(cave_|void_)?air$/.test(s) ? AIR3 : s;
    let id = index2.get(st);
    if (id === void 0) {
      id = out.length;
      out.push(st);
      index2.set(st, id);
    }
    return id;
  });
  if (out.length > 65535) throw new Error("Too many different block states (over 65535).");
  const data = new Uint16Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = remap[raw[i]] ?? 0;
  return { palette: out, data };
}
function checkSize2(x, y, z3) {
  if (x <= 0 || y <= 0 || z3 <= 0) throw new Error("The schematic is empty.");
  if (x * y * z3 > 64e6)
    throw new Error(`The schematic is too big to open (${x}\xD7${y}\xD7${z3}, over 64 million blocks).`);
}
function readSponge(root, name) {
  const nested = getCompound(root, "Schematic");
  const s = nested ?? root;
  const version = getNumber(s, "Version") ?? 1;
  const w = getNumber(s, "Width") ?? 0;
  const h = getNumber(s, "Height") ?? 0;
  const l = getNumber(s, "Length") ?? 0;
  const sx = w & 65535;
  const sy = h & 65535;
  const sz = l & 65535;
  checkSize2(sx, sy, sz);
  const blocks2 = version >= 3 ? getCompound(s, "Blocks") : s;
  const paletteTag = getCompound(blocks2, "Palette") ?? {};
  const palette = [];
  for (const [state, idx] of Object.entries(paletteTag))
    if (idx.t === "int") palette[idx.v] = canonicalFromString(state);
  for (let i = 0; i < palette.length; i++) palette[i] ??= AIR3;
  const dataTag = version >= 3 ? blocks2?.Data : s.BlockData;
  if (dataTag?.t !== "byteArray") throw new Error("The .schem file has no block data.");
  const raw = readVarints(dataTag.v, sx * sy * sz);
  const { palette: pal, data } = withAirFirst(palette, raw);
  const beList = getCompounds(blocks2, version >= 3 ? "BlockEntities" : "BlockEntities").length ? getCompounds(blocks2, "BlockEntities") : getCompounds(s, "TileEntities");
  const blockEntities = beList.flatMap((be) => {
    const pos = getInts(be, "Pos");
    if (!pos || pos.length < 3) return [];
    const id = getString(be, "Id") ?? getString(be, "id") ?? "";
    const inner = version >= 3 ? getCompound(be, "Data") ?? {} : { ...be };
    delete inner.Pos;
    delete inner.Id;
    return [
      {
        id: id.includes(":") ? id : `minecraft:${id}`,
        pos: [pos[0], pos[1], pos[2]],
        data: compoundToJson(inner)
      }
    ];
  });
  const offset = getInts(s, "Offset") ?? [0, 0, 0];
  let worldOrigin = null;
  if (version >= 3) {
    const origin = getInts(getCompound(getCompound(s, "Metadata"), "WorldEdit"), "Origin");
    if (origin)
      worldOrigin = [
        (origin[0] ?? 0) + (offset[0] ?? 0),
        (origin[1] ?? 0) + (offset[1] ?? 0),
        (origin[2] ?? 0) + (offset[2] ?? 0)
      ];
  } else if (offset.some((v) => v !== 0)) {
    worldOrigin = [offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0];
  }
  return {
    format: "sponge",
    size: [sx, sy, sz],
    palette: pal,
    data,
    blockEntities,
    dataVersion: getNumber(s, "DataVersion") ?? null,
    worldOrigin,
    name: getString(getCompound(s, "Metadata"), "Name") ?? name,
    warnings: []
  };
}
function readMcEdit(root, name) {
  const sx = getNumber(root, "Width") ?? 0;
  const sy = getNumber(root, "Height") ?? 0;
  const sz = getNumber(root, "Length") ?? 0;
  checkSize2(sx, sy, sz);
  const blocks2 = root.Blocks;
  const meta = root.Data;
  if (blocks2?.t !== "byteArray" || meta?.t !== "byteArray")
    throw new Error("The .schematic file has no block data.");
  const add = root.AddBlocks?.t === "byteArray" ? root.AddBlocks.v : null;
  const n = sx * sy * sz;
  const legacy = catalogData.legacyBlocks;
  const palette = [];
  const index2 = /* @__PURE__ */ new Map();
  const raw = new Uint32Array(n);
  const unknown = /* @__PURE__ */ new Set();
  for (let i = 0; i < n; i++) {
    let id = blocks2.v[i] & 255;
    if (add) {
      const a = add[i >> 1] & 255;
      id |= ((i & 1) === 0 ? a & 15 : a >> 4) << 8;
    }
    const m = meta.v[i] & 15;
    const key = id * 16 + m;
    let p = index2.get(key);
    if (p === void 0) {
      const state = legacy[`${id}:${m}`] ?? legacy[`${id}:0`];
      if (!state) unknown.add(id);
      p = palette.length;
      palette.push(state ? canonicalFromString(state) : AIR3);
      index2.set(key, p);
    }
    raw[i] = p;
  }
  const { palette: pal, data } = withAirFirst(palette, raw);
  const blockEntities = getCompounds(root, "TileEntities").flatMap((be) => {
    const x = getNumber(be, "x");
    const y = getNumber(be, "y");
    const z3 = getNumber(be, "z");
    if (x === void 0 || y === void 0 || z3 === void 0) return [];
    const inner = { ...be };
    for (const k of ["x", "y", "z", "id"]) delete inner[k];
    return [
      {
        id: `minecraft:${(getString(be, "id") ?? "").replace(/^minecraft:/, "").toLowerCase()}`,
        pos: [x, y, z3],
        data: compoundToJson(inner)
      }
    ];
  });
  const ox = getNumber(root, "WEOriginX");
  const oy = getNumber(root, "WEOriginY");
  const oz = getNumber(root, "WEOriginZ");
  return {
    format: "mcedit",
    size: [sx, sy, sz],
    palette: pal,
    data,
    blockEntities,
    dataVersion: null,
    worldOrigin: ox !== void 0 && oy !== void 0 && oz !== void 0 && (ox || oy || oz) ? [ox, oy, oz] : null,
    name,
    warnings: unknown.size ? [`Unknown block ids left as air: ${[...unknown].slice(0, 12).join(", ")}.`] : []
  };
}
function readLitematic(root, name) {
  const regions = getCompound(root, "Regions") ?? {};
  const parsed = [];
  for (const tag of Object.values(regions)) {
    if (tag.t !== "compound") continue;
    const r = tag.v;
    const pos = getCompound(r, "Position");
    const size2 = getCompound(r, "Size");
    const px = getNumber(pos, "x") ?? 0;
    const py = getNumber(pos, "y") ?? 0;
    const pz = getNumber(pos, "z") ?? 0;
    const sx = getNumber(size2, "x") ?? 0;
    const sy = getNumber(size2, "y") ?? 0;
    const sz = getNumber(size2, "z") ?? 0;
    const min = [
      px + (sx < 0 ? sx + 1 : 0),
      py + (sy < 0 ? sy + 1 : 0),
      pz + (sz < 0 ? sz + 1 : 0)
    ];
    const abs = [Math.abs(sx), Math.abs(sy), Math.abs(sz)];
    checkSize2(...abs);
    const palette2 = getCompounds(r, "BlockStatePalette").map(stateOfCompound);
    const bits = Math.max(2, Math.ceil(Math.log2(Math.max(2, palette2.length))));
    const states = r.BlockStates?.t === "longArray" ? r.BlockStates.words : new Uint32Array(0);
    parsed.push({ min, size: abs, palette: palette2, states, bits, tiles: getCompounds(r, "TileEntities") });
  }
  if (!parsed.length) throw new Error("The .litematic file has no regions.");
  const lo = [0, 1, 2].map((a) => Math.min(...parsed.map((p) => p.min[a])));
  const hi = [0, 1, 2].map(
    (a) => Math.max(...parsed.map((p) => p.min[a] + p.size[a]))
  );
  const size = [
    hi[0] - lo[0],
    hi[1] - lo[1],
    hi[2] - lo[2]
  ];
  checkSize2(...size);
  const palette = [AIR3];
  const pIndex = /* @__PURE__ */ new Map([[AIR3, 0]]);
  const data = new Uint16Array(size[0] * size[1] * size[2]);
  const blockEntities = [];
  for (const r of parsed) {
    const ids = r.palette.map((s) => {
      const st = /^minecraft:(cave_|void_)?air$/.test(s) ? AIR3 : s;
      let id = pIndex.get(st);
      if (id === void 0) {
        id = palette.length;
        palette.push(st);
        pIndex.set(st, id);
      }
      return id;
    });
    const [rx, ry, rz] = r.size;
    const mask2 = (1 << r.bits) - 1;
    let i = 0;
    for (let y = 0; y < ry; y++)
      for (let z3 = 0; z3 < rz; z3++)
        for (let x = 0; x < rx; x++, i++) {
          const bit2 = i * r.bits;
          const w = bit2 >>> 5;
          const off = bit2 & 31;
          let v = (r.states[w] ?? 0) >>> off;
          if (off + r.bits > 32) v |= (r.states[w + 1] ?? 0) << 32 - off;
          const pi = v & mask2;
          const id = ids[pi] ?? 0;
          if (id === 0) continue;
          const gx = x + r.min[0] - lo[0];
          const gy = y + r.min[1] - lo[1];
          const gz = z3 + r.min[2] - lo[2];
          data[gx + size[0] * (gz + size[2] * gy)] = id;
        }
    for (const be of r.tiles) {
      const x = getNumber(be, "x");
      const y = getNumber(be, "y");
      const z3 = getNumber(be, "z");
      if (x === void 0 || y === void 0 || z3 === void 0) continue;
      const inner = { ...be };
      for (const k of ["x", "y", "z", "id"]) delete inner[k];
      const gx = x + r.min[0] - lo[0];
      const gy = y + r.min[1] - lo[1];
      const gz = z3 + r.min[2] - lo[2];
      const state = palette[data[gx + size[0] * (gz + size[2] * gy)]] ?? AIR3;
      blockEntities.push({
        id: getString(be, "id") ?? state.replace(/\[.*$/, ""),
        pos: [gx, gy, gz],
        data: compoundToJson(inner)
      });
    }
  }
  return {
    format: "litematica",
    size,
    palette,
    data,
    blockEntities,
    dataVersion: getNumber(root, "MinecraftDataVersion") ?? null,
    worldOrigin: null,
    name: getString(getCompound(root, "Metadata"), "Name") ?? name,
    warnings: parsed.length > 1 ? [`${parsed.length} regions were merged into one volume.`] : []
  };
}
function readStructure(root, name) {
  const size = getInts(root, "size") ?? [];
  const sx = size[0] ?? 0;
  const sy = size[1] ?? 0;
  const sz = size[2] ?? 0;
  checkSize2(sx, sy, sz);
  const palettes = getList(root, "palettes");
  const paletteTags = palettes.length && palettes[0]?.t === "list" ? palettes[0].v : getList(root, "palette");
  const palette = paletteTags.flatMap((t) => t.t === "compound" ? [stateOfCompound(t.v)] : []);
  const raw = new Uint32Array(sx * sy * sz);
  const air = palette.length;
  palette.push(AIR3);
  raw.fill(air);
  const blockEntities = [];
  for (const b of getCompounds(root, "blocks")) {
    const pos = getInts(b, "pos");
    const state = getNumber(b, "state");
    if (!pos || state === void 0) continue;
    const [x = 0, y = 0, z3 = 0] = pos;
    if (x < 0 || y < 0 || z3 < 0 || x >= sx || y >= sy || z3 >= sz) continue;
    raw[x + sx * (z3 + sz * y)] = state;
    const nbt = getCompound(b, "nbt");
    if (nbt) {
      const inner = { ...nbt };
      delete inner.id;
      blockEntities.push({
        id: getString(nbt, "id") ?? (palette[state] ?? AIR3).replace(/\[.*$/, ""),
        pos: [x, y, z3],
        data: compoundToJson(inner)
      });
    }
  }
  const { palette: pal, data } = withAirFirst(palette, raw);
  return {
    format: "structure",
    size: [sx, sy, sz],
    palette: pal,
    data,
    blockEntities,
    dataVersion: getNumber(root, "DataVersion") ?? null,
    worldOrigin: null,
    name,
    warnings: []
  };
}
function readSchematic(buf, filename = "") {
  const { root } = readNbt(buf);
  const base = filename.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") || null;
  if (getCompound(root, "Regions") && root.MinecraftDataVersion !== void 0)
    return readLitematic(root, base);
  if (getCompound(root, "Schematic")?.Version !== void 0 || root.Palette || root.BlockData)
    return readSponge(root, base);
  if (root.Blocks?.t === "byteArray") return readMcEdit(root, base);
  if (root.size && (root.palette || root.palettes) && root.blocks) return readStructure(root, base);
  throw new Error(
    "Unrecognised schematic: expected WorldEdit .schem, MCEdit .schematic, Litematica .litematic or a structure .nbt."
  );
}

// packages/formats/src/index.ts
var FORMAT_EXTENSIONS = {
  schem: ".schem",
  schem3: ".schem",
  schematic: ".schematic",
  litematic: ".litematic",
  nbt: ".nbt",
  datapack: ".zip",
  materials: ".csv"
};
function formatsFor(version) {
  const legacy = version.legacy;
  const dv = version.dataVersion ?? 0;
  const info = (id, available, recommended, reason) => ({
    id,
    extension: FORMAT_EXTENSIONS[id],
    available,
    recommended: available && recommended,
    ...available ? {} : { reason }
  });
  return [
    info("schem", !legacy, !legacy, "Sponge .schem needs Minecraft 1.13+; use .schematic."),
    info(
      "schem3",
      !legacy && dv >= 3700,
      false,
      "Sponge v3 needs WorldEdit 7.3+ (Minecraft 1.20.4+)."
    ),
    info(
      "schematic",
      legacy,
      legacy,
      "The legacy .schematic format is only for Minecraft 1.8\u20131.12."
    ),
    info("litematic", !legacy, false, "Litematica exports here target 1.13+."),
    info("nbt", !legacy, false, "Structure files with modern block states need 1.13+."),
    info(
      "datapack",
      datapacksAvailable(version),
      false,
      "Data packs need Minecraft 1.13+; use the .schematic with WorldEdit."
    ),
    info("materials", true, false)
  ];
}
function safeFilename(name) {
  const cleaned = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").trim().replace(/[^A-Za-z0-9-_]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return cleaned || "build";
}
function exportBuild(format, input) {
  const fmt = formatsFor(input.version).find((f) => f.id === format);
  if (!fmt) throw new Error(`Unknown export format "${format}".`);
  if (!fmt.available) throw new Error(fmt.reason ?? `Format ${format} is not available.`);
  const base = safeFilename(input.name);
  const filename = `${base}${fmt.extension}`;
  switch (format) {
    case "schem":
      return { ...writeSpongeV2(input), filename, mime: "application/octet-stream" };
    case "schem3":
      return { ...writeSpongeV3(input), filename, mime: "application/octet-stream" };
    case "schematic":
      return { ...writeMcEdit(input), filename, mime: "application/octet-stream" };
    case "litematic":
      return { ...writeLitematic(input), filename, mime: "application/octet-stream" };
    case "nbt":
      return { ...writeStructure(input), filename, mime: "application/octet-stream" };
    case "datapack": {
      const pack = writeDatapack({
        name: input.name,
        version: input.version,
        ...input.datapack ?? {
          place: { kind: "here" },
          changes: datapackChangesFromVolume(input.volume, input.anchor)
        }
      });
      return {
        buffer: pack.zip,
        filename: `${pack.folder}.zip`,
        mime: "application/zip",
        warnings: [
          `In the game: put the .zip in the world's datapacks folder, /reload, then /function ${pack.functionId}/build (undo: /function ${pack.functionId}/undo).`,
          ...pack.warnings
        ]
      };
    }
    case "materials": {
      const cat = getCatalog(input.version);
      const csv = materialListCsv(materialList(input.volume), (item) => cat.displayName(item));
      return {
        buffer: Buffer.from(csv, "utf8"),
        filename: `${base}_materials.csv`,
        mime: "text/csv",
        warnings: []
      };
    }
  }
}

// packages/world/src/chunk.ts
var AIR4 = "minecraft:air";
var NO_SPAN_DATA_VERSION = 2529;
var MIN_WRITE_DATA_VERSION = 1952;
function unpackIndices(words, bits, count, spanning) {
  const out = new Uint16Array(count);
  if (bits <= 0) return out;
  const mask2 = (1 << bits) - 1;
  const perLong = Math.floor(64 / bits);
  for (let i = 0; i < count; i++) {
    const g = spanning ? i * bits : Math.floor(i / perLong) * 64 + i % perLong * bits;
    const w = g >>> 5;
    const o = g & 31;
    let v = (words[w] ?? 0) >>> o;
    if (o + bits > 32) v |= (words[w + 1] ?? 0) << 32 - o;
    out[i] = v & mask2;
  }
  return out;
}
function packIndices(values, bits, spanning) {
  const perLong = Math.floor(64 / bits);
  const longs = spanning ? Math.ceil(values.length * bits / 64) : Math.ceil(values.length / perLong);
  const words = new Uint32Array(longs * 2);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === 0) continue;
    const g = spanning ? i * bits : Math.floor(i / perLong) * 64 + i % perLong * bits;
    const w = g >>> 5;
    const o = g & 31;
    words[w] = (words[w] | v << o) >>> 0;
    if (o + bits > 32) words[w + 1] = (words[w + 1] | v >>> 32 - o) >>> 0;
  }
  return words;
}
function stateBits(paletteSize) {
  return Math.max(4, Math.ceil(Math.log2(Math.max(2, paletteSize))));
}
function statesOf(paletteTags) {
  return paletteTags.map((t) => {
    if (t.t !== "compound") return AIR4;
    const props = {};
    for (const [k, v] of Object.entries(getCompound(t.v, "Properties") ?? {}))
      if (v.t === "string") props[k] = v.v;
    const name = getString(t.v, "Name") ?? AIR4;
    return /^minecraft:(cave_|void_)?air$/.test(name) ? AIR4 : canonicalState(name, props);
  });
}
function nibble(arr, i) {
  if (!arr) return 0;
  return arr[i >> 1] >> (i & 1) * 4 & 15;
}
var legacyStates = null;
function legacyState(id, meta) {
  if (!legacyStates) {
    legacyStates = /* @__PURE__ */ new Map();
    for (const [key, state] of Object.entries(catalogData.legacyBlocks)) {
      const [i, m] = key.split(":").map(Number);
      legacyStates.set(i * 16 + m, canonicalFromString(state));
    }
  }
  return legacyStates.get(id * 16 + meta) ?? legacyStates.get(id * 16) ?? null;
}
var COMPLETE = /* @__PURE__ */ new Set(["full", "fullchunk", "postprocessed"]);
function decodeChunk(nbt) {
  const { name, root } = readNbt(nbt);
  const dataVersion = getNumber(root, "DataVersion") ?? 0;
  const level = getCompound(root, "Level");
  const sectionsRoot = level ?? root;
  const sectionTags = getCompounds(sectionsRoot, level ? "Sections" : "sections");
  const isLegacy = !!level && sectionTags.some((s) => s.Blocks?.t === "byteArray");
  const format = level ? isLegacy ? "legacy" : "level" : "flat";
  const statusRaw = (getString(sectionsRoot, "Status") ?? "").replace(/^minecraft:/, "");
  const complete = format === "legacy" ? getNumber(level, "TerrainPopulated") === 1 : COMPLETE.has(statusRaw) || statusRaw === "" && format !== "flat";
  const sections = /* @__PURE__ */ new Map();
  const unknown = /* @__PURE__ */ new Set();
  const spanning = dataVersion < NO_SPAN_DATA_VERSION;
  for (const s of sectionTags) {
    const y = getNumber(s, "Y");
    if (y === void 0) continue;
    if (format === "flat") {
      const bs = getCompound(s, "block_states");
      if (!bs) continue;
      const palette = statesOf(getList(bs, "palette"));
      if (!palette.length) continue;
      const data = bs.data?.t === "longArray" ? bs.data.words : null;
      const blocks2 = palette.length === 1 || !data ? new Uint16Array(4096) : unpackIndices(data, stateBits(palette.length), 4096, false);
      sections.set(y, { y, palette, blocks: blocks2 });
    } else if (format === "level") {
      const paletteTags = getList(s, "Palette");
      if (!paletteTags.length) continue;
      const palette = statesOf(paletteTags);
      const data = s.BlockStates?.t === "longArray" ? s.BlockStates.words : null;
      const blocks2 = data ? unpackIndices(data, stateBits(palette.length), 4096, spanning) : new Uint16Array(4096);
      sections.set(y, { y, palette, blocks: blocks2 });
    } else {
      const ids = s.Blocks?.t === "byteArray" ? s.Blocks.v : null;
      if (!ids) continue;
      const meta = s.Data?.t === "byteArray" ? s.Data.v : null;
      const add = s.Add?.t === "byteArray" ? s.Add.v : null;
      const palette = [AIR4];
      const index2 = /* @__PURE__ */ new Map([[AIR4, 0]]);
      const blocks2 = new Uint16Array(4096);
      for (let i = 0; i < 4096; i++) {
        const id = ids[i] & 255 | nibble(add, i) << 8;
        if (id === 0) continue;
        const state = legacyState(id, nibble(meta, i));
        if (!state) {
          unknown.add(id);
          continue;
        }
        let p = index2.get(state);
        if (p === void 0) {
          p = palette.length;
          palette.push(state);
          index2.set(state, p);
        }
        blocks2[i] = p;
      }
      sections.set(y, { y, palette, blocks: blocks2 });
    }
  }
  const cx = getNumber(sectionsRoot, "xPos") ?? 0;
  const cz = getNumber(sectionsRoot, "zPos") ?? 0;
  const blockEntities = getCompounds(sectionsRoot, level ? "TileEntities" : "block_entities");
  return {
    cx,
    cz,
    dataVersion,
    format,
    complete,
    sections,
    blockEntities,
    rootName: name,
    root,
    unknownIds: [...unknown]
  };
}
function stateTag(state) {
  const br = state.indexOf("[");
  const name = br < 0 ? state : state.slice(0, br);
  if (br < 0) return compound({ Name: str(name) });
  const props = {};
  for (const pair of state.slice(br + 1, -1).split(",")) {
    const eq = pair.indexOf("=");
    if (eq > 0) props[pair.slice(0, eq)] = str(pair.slice(eq + 1));
  }
  return compound({ Name: str(name), Properties: compound(props) });
}
function posOf(c) {
  const x = getNumber(c, "x");
  const y = getNumber(c, "y");
  const z3 = getNumber(c, "z");
  return x === void 0 || y === void 0 || z3 === void 0 ? null : `${x},${y},${z3}`;
}
function applyChanges(chunk, changes) {
  if (chunk.format === "legacy" || chunk.dataVersion < MIN_WRITE_DATA_VERSION)
    throw new Error(
      "This part of the world was saved by Minecraft 1.13 or older: open it once in 1.14+ first."
    );
  const flat = chunk.format === "flat";
  const holder = flat ? chunk.root : getCompound(chunk.root, "Level");
  const sectionKey = flat ? "sections" : "Sections";
  const sectionList = holder[sectionKey];
  const sectionTags = sectionList?.t === "list" ? sectionList.v.flatMap((t) => t.t === "compound" ? [t.v] : []) : [];
  const tagByY = /* @__PURE__ */ new Map();
  for (const s of sectionTags) {
    const y = getNumber(s, "Y");
    if (y !== void 0) tagByY.set(y, s);
  }
  const touched = /* @__PURE__ */ new Set();
  const changedPos = /* @__PURE__ */ new Set();
  const newEntities = [];
  for (const c of changes) {
    const sy = c.y >> 4;
    let sec = chunk.sections.get(sy);
    if (!sec) {
      sec = { y: sy, palette: [AIR4], blocks: new Uint16Array(4096) };
      chunk.sections.set(sy, sec);
    }
    let p = sec.palette.indexOf(c.state);
    if (p < 0) p = sec.palette.push(c.state) - 1;
    sec.blocks[(c.y & 15) << 8 | (c.z & 15) << 4 | c.x & 15] = p;
    touched.add(sy);
    changedPos.add(`${c.x},${c.y},${c.z}`);
    if (c.nbt) {
      const data = jsonToTag(c.nbt);
      const id = c.state.replace(/\[.*$/, "");
      newEntities.push({
        ...data.t === "compound" ? data.v : {},
        id: str(typeof c.nbt.id === "string" ? c.nbt.id : id),
        x: { t: "int", v: c.x },
        y: { t: "int", v: c.y },
        z: { t: "int", v: c.z },
        keepPacked: { t: "byte", v: 0 }
      });
    }
  }
  const spanning = chunk.dataVersion < NO_SPAN_DATA_VERSION;
  for (const sy of touched) {
    const sec = chunk.sections.get(sy);
    const used = new Uint8Array(sec.palette.length);
    for (let i = 0; i < 4096; i++) used[sec.blocks[i]] = 1;
    const remap = new Uint16Array(sec.palette.length);
    const palette = [];
    for (let i = 0; i < sec.palette.length; i++) {
      if (!used[i]) continue;
      remap[i] = palette.length;
      palette.push(sec.palette[i]);
    }
    const blocks2 = new Uint16Array(4096);
    for (let i = 0; i < 4096; i++) blocks2[i] = remap[sec.blocks[i]];
    sec.palette = palette;
    sec.blocks = blocks2;
    let tag = tagByY.get(sy);
    if (!tag) {
      tag = { Y: { t: "byte", v: sy } };
      if (flat) {
        const near = [...tagByY.entries()].sort(
          (a, b) => Math.abs(a[0] - sy) - Math.abs(b[0] - sy)
        )[0];
        const biomes = near ? getCompound(near[1], "biomes") : void 0;
        tag.biomes = compound(biomes ?? { palette: list("string", [str("minecraft:plains")]) });
      }
      tagByY.set(sy, tag);
      sectionTags.push(tag);
    }
    const paletteTag = list("compound", palette.map(stateTag));
    const words = packIndices(blocks2, stateBits(palette.length), flat ? false : spanning);
    if (flat) {
      tag.block_states = compound(
        palette.length === 1 ? { palette: paletteTag } : { palette: paletteTag, data: { t: "longArray", words } }
      );
    } else {
      tag.Palette = paletteTag;
      tag.BlockStates = { t: "longArray", words };
    }
    delete tag.BlockLight;
    delete tag.SkyLight;
  }
  sectionTags.sort((a, b) => (getNumber(a, "Y") ?? 0) - (getNumber(b, "Y") ?? 0));
  holder[sectionKey] = list(
    "compound",
    sectionTags.map((v) => compound(v))
  );
  const beKey = flat ? "block_entities" : "TileEntities";
  const kept = getCompounds(holder, beKey).filter((be) => {
    const p = posOf(be);
    return !p || !changedPos.has(p);
  });
  holder[beKey] = list(
    "compound",
    [...kept, ...newEntities].map((v) => compound(v))
  );
  for (const key of flat ? ["block_ticks", "fluid_ticks"] : ["TileTicks", "LiquidTicks"]) {
    if (holder[key]?.t !== "list") continue;
    const ticks = getCompounds(holder, key).filter((t) => {
      const p = posOf(t);
      return !p || !changedPos.has(p);
    });
    holder[key] = list(
      "compound",
      ticks.map((v) => compound(v))
    );
  }
  holder.isLightOn = { t: "byte", v: 0 };
  holder.Heightmaps = compound({});
  return writeNbt(chunk.rootName, chunk.root);
}

// packages/world/src/region.ts
import { deflateSync, gunzipSync as gunzipSync2, inflateSync as inflateSync2 } from "node:zlib";

// packages/world/src/lz4.ts
var MAGIC = Buffer.from("LZ4Block", "latin1");
var HEADER = MAGIC.length + 1 + 4 + 4 + 4;
function decodeBlock(src, start, end, out, op) {
  let ip = start;
  while (ip < end) {
    const token = src[ip++];
    let lit = token >>> 4;
    if (lit === 15) {
      let b;
      do {
        b = src[ip++];
        lit += b;
      } while (b === 255 && ip < end);
    }
    if (ip + lit > end || op + lit > out.length) throw new Error("Corrupt LZ4 data.");
    src.copy(out, op, ip, ip + lit);
    ip += lit;
    op += lit;
    if (ip >= end) break;
    const offset = src[ip] | src[ip + 1] << 8;
    ip += 2;
    if (offset === 0 || offset > op) throw new Error("Corrupt LZ4 data.");
    let len = token & 15;
    if (len === 15) {
      let b;
      do {
        b = src[ip++];
        len += b;
      } while (b === 255 && ip < end);
    }
    len += 4;
    if (op + len > out.length) throw new Error("Corrupt LZ4 data.");
    let from = op - offset;
    for (let i = 0; i < len; i++) out[op++] = out[from++];
  }
  return op;
}
function lz4BlockStreamDecode(src) {
  const parts2 = [];
  let p = 0;
  while (p + HEADER <= src.length) {
    if (!src.subarray(p, p + MAGIC.length).equals(MAGIC))
      throw new Error("Not an LZ4Block stream.");
    const token = src[p + MAGIC.length];
    const compressed = src.readInt32LE(p + MAGIC.length + 1);
    const original = src.readInt32LE(p + MAGIC.length + 5);
    p += HEADER;
    if (original === 0) break;
    if (compressed < 0 || original < 0 || p + compressed > src.length)
      throw new Error("Corrupt LZ4 data.");
    const method = token & 240;
    if (method === 16) {
      parts2.push(Buffer.from(src.subarray(p, p + compressed)));
    } else if (method === 32) {
      const out = Buffer.alloc(original);
      const n = decodeBlock(src, p, p + compressed, out, 0);
      if (n !== original) throw new Error("Corrupt LZ4 data.");
      parts2.push(out);
    } else {
      throw new Error("Unknown LZ4 block method.");
    }
    p += compressed;
  }
  return Buffer.concat(parts2);
}

// packages/world/src/region.ts
var SECTOR = 4096;
var EXTERNAL = 128;
function decompressChunk(type, payload2) {
  switch (type & 127) {
    case 1:
      return gunzipSync2(payload2);
    case 2:
      return inflateSync2(payload2);
    case 3:
      return payload2;
    case 4:
      return lz4BlockStreamDecode(payload2);
    default:
      throw new Error(`Unsupported chunk compression ${type & 127}.`);
  }
}
var RegionFile = class _RegionFile {
  constructor(rx, rz) {
    this.rx = rx;
    this.rz = rz;
  }
  rx;
  rz;
  chunks = new Array(1024).fill(null);
  static index(cx, cz) {
    return (cx & 31) + (cz & 31) * 32;
  }
  /** Parse a region file; `external(cx, cz)` reads an oversized chunk's c.X.Z.mcc. */
  static parse(buf, rx, rz, external) {
    const region = new _RegionFile(rx, rz);
    if (buf.length < 2 * SECTOR) return region;
    for (let i = 0; i < 1024; i++) {
      const loc = buf.readUInt32BE(i * 4);
      const offset = loc >>> 8;
      const count = loc & 255;
      if (offset < 2 || count === 0) continue;
      const start = offset * SECTOR;
      if (start + 5 > buf.length) continue;
      const length = buf.readUInt32BE(start);
      if (length < 1 || start + 4 + length > buf.length) continue;
      const type = buf[start + 4];
      let payload2 = buf.subarray(start + 5, start + 4 + length);
      if (type & EXTERNAL) {
        const cx = rx * 32 + (i & 31);
        const cz = rz * 32 + (i >> 5);
        payload2 = external?.(cx, cz) ?? null;
        if (!payload2) continue;
      }
      region.chunks[i] = { type, payload: payload2, timestamp: buf.readUInt32BE(SECTOR + i * 4) };
    }
    return region;
  }
  has(cx, cz) {
    return this.chunks[_RegionFile.index(cx, cz)] !== null;
  }
  /** The chunk's NBT bytes, uncompressed, or null when it was never generated. */
  read(cx, cz) {
    const c = this.chunks[_RegionFile.index(cx, cz)];
    return c ? decompressChunk(c.type, c.payload) : null;
  }
  write(cx, cz, nbt, timestamp = Math.floor(Date.now() / 1e3)) {
    this.chunks[_RegionFile.index(cx, cz)] = { type: 2, payload: deflateSync(nbt), timestamp };
  }
  /** The region file, plus the .mcc files of chunks too big for 255 sectors (by file name). */
  serialize() {
    const header = Buffer.alloc(2 * SECTOR);
    const bodies = [];
    const external = /* @__PURE__ */ new Map();
    let sector = 2;
    for (let i = 0; i < 1024; i++) {
      const c = this.chunks[i];
      if (!c) continue;
      let type = c.type & 127;
      let payload2 = c.payload;
      if (Math.ceil((payload2.length + 5) / SECTOR) > 255) {
        external.set(`c.${this.rx * 32 + (i & 31)}.${this.rz * 32 + (i >> 5)}.mcc`, payload2);
        type |= EXTERNAL;
        payload2 = Buffer.alloc(0);
      }
      const sectors = Math.ceil((payload2.length + 5) / SECTOR);
      const body = Buffer.alloc(sectors * SECTOR);
      body.writeUInt32BE(payload2.length + 1, 0);
      body[4] = type;
      payload2.copy(body, 5);
      header.writeUInt32BE((sector << 8 | sectors) >>> 0, i * 4);
      header.writeUInt32BE(c.timestamp >>> 0, SECTOR + i * 4);
      bodies.push(body);
      sector += sectors;
    }
    return { region: Buffer.concat([header, ...bodies]), external };
  }
};

// packages/world/src/saves.ts
import { createHash as createHash2 } from "node:crypto";
import { existsSync as existsSync4, readdirSync, readFileSync as readFileSync3, statSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename, delimiter, join as join4, resolve } from "node:path";
var OVERWORLD = "minecraft:overworld";
var LEGACY_DIMENSIONS = {
  "minecraft:overworld": "",
  "minecraft:the_nether": "DIM-1",
  "minecraft:the_end": "DIM1"
};
var DIMENSION_IDS = {
  0: OVERWORLD,
  [-1]: "minecraft:the_nether",
  1: "minecraft:the_end"
};
function worldId(path2) {
  return createHash2("sha1").update(resolve(path2)).digest("hex").slice(0, 12);
}
function dirs(path2) {
  try {
    return readdirSync(path2, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join4(path2, d.name));
  } catch {
    return [];
  }
}
function findSavesFolders(minecraftDir2) {
  const home = homedir2();
  const appData = process.env.APPDATA ?? (process.platform === "darwin" ? join4(home, "Library", "Application Support") : join4(home, "AppData", "Roaming"));
  const dataHome = process.env.XDG_DATA_HOME ?? join4(home, ".local", "share");
  const support = process.platform === "darwin" ? join4(home, "Library", "Application Support") : null;
  const out = [];
  const add = (path2, launcher) => {
    if (existsSync4(path2) && !out.some((s) => resolve(s.path) === resolve(path2)))
      out.push({ path: path2, launcher });
  };
  for (const extra of (process.env.MSL_SAVES ?? "").split(delimiter).filter(Boolean))
    add(extra, "Custom");
  if (minecraftDir2) add(join4(minecraftDir2, "saves"), "Minecraft Launcher");
  add(join4(home, ".minecraft", "saves"), "Minecraft Launcher");
  add(
    join4(home, ".var", "app", "com.mojang.Minecraft", ".minecraft", "saves"),
    "Minecraft Launcher"
  );
  const instanceRoots = [];
  for (const base of [appData, dataHome, support].filter((p) => !!p)) {
    instanceRoots.push([join4(base, "PrismLauncher", "instances"), "Prism Launcher"]);
    instanceRoots.push([join4(base, "MultiMC", "instances"), "MultiMC"]);
    instanceRoots.push([join4(base, "ModrinthApp", "profiles"), "Modrinth"]);
    instanceRoots.push([join4(base, "com.modrinth.theseus", "profiles"), "Modrinth"]);
  }
  instanceRoots.push([join4(home, "curseforge", "minecraft", "Instances"), "CurseForge"]);
  instanceRoots.push([
    join4(home, "Documents", "curseforge", "minecraft", "Instances"),
    "CurseForge"
  ]);
  for (const [root, launcher] of instanceRoots) {
    for (const inst of dirs(root)) {
      const name = basename(inst);
      for (const sub of [".minecraft", "minecraft", ""])
        add(join4(inst, sub, "saves"), `${launcher}: ${name}`);
    }
  }
  return out;
}
function readLevelDat(worldDir) {
  for (const file of ["level.dat", "level.dat_old"]) {
    try {
      const root = readNbt(readFileSync3(join4(worldDir, file))).root;
      return getCompound(root, "Data") ?? null;
    } catch {
    }
  }
  return null;
}
function dimensionName(c, key) {
  const t = c?.[key];
  if (t?.t === "string") return t.v.includes(":") ? t.v : `minecraft:${t.v}`;
  const n = getNumber(c, key);
  return n === void 0 ? OVERWORLD : DIMENSION_IDS[n] ?? OVERWORLD;
}
function playerOf(c) {
  const pos = getList(c, "Pos").map((t) => t.t === "double" || t.t === "float" ? t.v : 0);
  if (pos.length < 3) return null;
  return {
    pos: [Math.floor(pos[0]), Math.floor(pos[1]), Math.floor(pos[2])],
    dimension: dimensionName(c, "Dimension")
  };
}
function findPlayer(worldDir, data) {
  const inLevel = playerOf(getCompound(data, "Player"));
  if (inLevel) return inLevel;
  let newest = null;
  for (const dir of ["players/data", "players", "playerdata"]) {
    const full = join4(worldDir, dir);
    let names;
    try {
      names = readdirSync(full);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".dat")) continue;
      try {
        const mtime = statSync(join4(full, n)).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { file: join4(full, n), mtime };
      } catch {
      }
    }
  }
  if (!newest) return null;
  try {
    return playerOf(readNbt(readFileSync3(newest.file)).root);
  } catch {
    return null;
  }
}
function hasRegions(dir) {
  try {
    return readdirSync(dir).some((n) => n.endsWith(".mca") || n.endsWith(".mcr"));
  } catch {
    return false;
  }
}
function regionDirs(worldDir, dimension) {
  const [ns, path2] = dimension.includes(":") ? dimension.split(":", 2) : ["minecraft", dimension];
  const out = [join4(worldDir, "dimensions", ns, path2, "region")];
  const legacy = LEGACY_DIMENSIONS[dimension];
  if (legacy !== void 0) out.push(join4(worldDir, legacy, "region"));
  return out;
}
function regionDir(worldDir, dimension) {
  return regionDirs(worldDir, dimension).find(hasRegions) ?? null;
}
function listDimensions(worldDir) {
  const found = /* @__PURE__ */ new Set();
  for (const dim of Object.keys(LEGACY_DIMENSIONS)) if (regionDir(worldDir, dim)) found.add(dim);
  for (const nsDir of dirs(join4(worldDir, "dimensions")))
    for (const dimDir of dirs(nsDir))
      if (hasRegions(join4(dimDir, "region"))) found.add(`${basename(nsDir)}:${basename(dimDir)}`);
  return [...found];
}
var GAME_MODES = ["survival", "creative", "adventure", "spectator"];
function readWorld(worldDir, launcher = "Folder") {
  const data = readLevelDat(worldDir);
  if (!data) return null;
  const version = getString(getCompound(data, "Version"), "Name") ?? null;
  const spawnPos = getCompound(data, "spawn")?.pos;
  let spawn2 = null;
  if (spawnPos?.t === "intArray" && spawnPos.v.length >= 3)
    spawn2 = [spawnPos.v[0], spawnPos.v[1], spawnPos.v[2]];
  else {
    const sx = getNumber(data, "SpawnX");
    const sy = getNumber(data, "SpawnY");
    const sz = getNumber(data, "SpawnZ");
    if (sx !== void 0 && sy !== void 0 && sz !== void 0) spawn2 = [sx, sy, sz];
  }
  const mode = getNumber(data, "GameType");
  return {
    id: worldId(worldDir),
    path: resolve(worldDir),
    folder: basename(worldDir),
    name: getString(data, "LevelName") ?? basename(worldDir),
    launcher,
    version,
    dataVersion: getNumber(data, "DataVersion") ?? null,
    lastPlayed: getNumber(data, "LastPlayed") ?? null,
    gameMode: mode !== void 0 ? GAME_MODES[mode] ?? null : null,
    hardcore: getNumber(data, "hardcore") === 1,
    cheats: getNumber(data, "allowCommands") === 1,
    player: findPlayer(worldDir, data),
    spawn: spawn2,
    dimensions: listDimensions(worldDir),
    hasIcon: existsSync4(join4(worldDir, "icon.png"))
  };
}
function listWorlds(minecraftDir2) {
  const out = [];
  for (const saves of findSavesFolders(minecraftDir2)) {
    for (const dir of dirs(saves.path)) {
      if (!existsSync4(join4(dir, "level.dat"))) continue;
      const w = readWorld(dir, saves.launcher);
      if (w) out.push(w);
    }
  }
  return out.sort((a, b) => (b.lastPlayed ?? 0) - (a.lastPlayed ?? 0));
}

// packages/world/src/site.ts
import { existsSync as existsSync5, readFileSync as readFileSync4 } from "node:fs";
import { join as join5 } from "node:path";
var MAX_SITE_RADIUS = 128;
var classCache = /* @__PURE__ */ new Map();
function classOf(state) {
  let c = classCache.get(state);
  if (c === void 0) {
    c = terrainClass(blockNameOf(state));
    classCache.set(state, c);
  }
  return c;
}
function columnHeights(palette, data, size) {
  const [sx, sy, sz] = size;
  const classes = palette.map(classOf);
  const n = sx * sz;
  const ground = new Int16Array(n).fill(-1);
  const top = new Int16Array(n).fill(-1);
  const water = new Int16Array(n).fill(-1);
  for (let z3 = 0; z3 < sz; z3++) {
    for (let x = 0; x < sx; x++) {
      const col = x + sx * z3;
      for (let y = sy - 1; y >= 0; y--) {
        const c = classes[data[x + sx * (z3 + sz * y)]];
        if (c === "air") continue;
        if (top[col] === -1) top[col] = y;
        if (c === "liquid" && water[col] === -1) water[col] = y;
        if (c === "ground") {
          ground[col] = y;
          break;
        }
      }
    }
  }
  return { ground, top, water };
}
function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function blockEntityId(raw) {
  if (raw.includes(":")) return raw;
  return `minecraft:${raw.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()}`;
}
function readWorldSite(worldDir, options) {
  const dimension = options.dimension ?? OVERWORLD;
  const radius = Math.round(options.radius);
  if (!(radius >= 4 && radius <= MAX_SITE_RADIUS))
    throw new Error(`The radius must be between 4 and ${MAX_SITE_RADIUS} blocks.`);
  const dir = regionDir(worldDir, dimension);
  if (!dir) throw new Error(`This world has no saved ${dimension} chunks.`);
  const [cxw, czw] = [
    Math.floor(options.center[0]),
    Math.floor(options.center[options.center.length - 1])
  ];
  const x0 = cxw - radius;
  const x1 = cxw + radius;
  const z0 = czw - radius;
  const z1 = czw + radius;
  const regions = /* @__PURE__ */ new Map();
  const regionAt = (rx, rz) => {
    const key = `${rx},${rz}`;
    if (!regions.has(key)) {
      const file = join5(dir, `r.${rx}.${rz}.mca`);
      regions.set(
        key,
        existsSync5(file) ? RegionFile.parse(readFileSync4(file), rx, rz, (cx, cz) => {
          const mcc = join5(dir, `c.${cx}.${cz}.mcc`);
          return existsSync5(mcc) ? readFileSync4(mcc) : null;
        }) : null
      );
    }
    return regions.get(key) ?? null;
  };
  const chunks = /* @__PURE__ */ new Map();
  let missing = 0;
  let incomplete = 0;
  let oldFormat = 0;
  let unreadable = 0;
  const unknownIds = /* @__PURE__ */ new Set();
  let minDataVersion = Infinity;
  let maxDataVersion = 0;
  let bottom = Infinity;
  let topLimit = -Infinity;
  for (let cx = x0 >> 4; cx <= x1 >> 4; cx++) {
    for (let cz = z0 >> 4; cz <= z1 >> 4; cz++) {
      const region = regionAt(cx >> 5, cz >> 5);
      let bytes = null;
      try {
        bytes = region?.read(cx, cz) ?? null;
      } catch {
        unreadable++;
        continue;
      }
      if (!bytes) {
        missing++;
        continue;
      }
      let chunk;
      try {
        chunk = decodeChunk(bytes);
      } catch {
        unreadable++;
        continue;
      }
      if (!chunk.complete) incomplete++;
      if (chunk.format === "legacy" || chunk.dataVersion < MIN_WRITE_DATA_VERSION) oldFormat++;
      chunk.unknownIds.forEach((id) => unknownIds.add(id));
      minDataVersion = Math.min(minDataVersion, chunk.dataVersion);
      maxDataVersion = Math.max(maxDataVersion, chunk.dataVersion);
      for (const y of chunk.sections.keys()) {
        bottom = Math.min(bottom, y * 16);
        topLimit = Math.max(topLimit, y * 16 + 15);
      }
      chunks.set(`${cx},${cz}`, chunk);
    }
  }
  if (!chunks.size)
    throw new Error(
      `No saved chunks around ${cxw}, ${czw} in ${dimension}: walk there in the game, then save and quit.`
    );
  const sx = x1 - x0 + 1;
  const sz = z1 - z0 + 1;
  const groundCol = new Int32Array(sx * sz).fill(-1e5);
  const topCol = new Int32Array(sx * sz).fill(-1e5);
  for (const chunk of chunks.values()) {
    const ys = [...chunk.sections.keys()].sort((a, b) => b - a);
    for (let lz = 0; lz < 16; lz++) {
      const wz = chunk.cz * 16 + lz;
      if (wz < z0 || wz > z1) continue;
      for (let lx = 0; lx < 16; lx++) {
        const wx = chunk.cx * 16 + lx;
        if (wx < x0 || wx > x1) continue;
        const col = wx - x0 + sx * (wz - z0);
        scan: for (const sy2 of ys) {
          const s = chunk.sections.get(sy2);
          if (!s) continue;
          for (let y = 15; y >= 0; y--) {
            const state = s.palette[s.blocks[y << 8 | lz << 4 | lx]] ?? AIR4;
            const c = classOf(state);
            if (c === "air") continue;
            if (topCol[col] === -1e5) topCol[col] = sy2 * 16 + y;
            if (c === "ground") {
              groundCol[col] = sy2 * 16 + y;
              break scan;
            }
          }
        }
      }
    }
  }
  const grounds = [...groundCol].filter((g) => g > -1e5);
  let minGround = Infinity;
  let maxGround = -Infinity;
  for (const g of grounds) {
    if (g < minGround) minGround = g;
    if (g > maxGround) maxGround = g;
  }
  if (!grounds.length) minGround = maxGround = bottom;
  let maxTop = maxGround;
  for (const t of topCol) if (t > maxTop) maxTop = t;
  const y0 = Math.max(bottom, minGround - (options.below ?? 12));
  const y1 = Math.min(topLimit, Math.max(maxTop + 1, maxGround + (options.above ?? 64)));
  const sy = y1 - y0 + 1;
  const palette = [AIR4];
  const index2 = /* @__PURE__ */ new Map([[AIR4, 0]]);
  const data = new Uint16Array(sx * sy * sz);
  const blockEntities = [];
  for (const chunk of chunks.values()) {
    for (const s of chunk.sections.values()) {
      const by = s.y * 16;
      if (by + 15 < y0 || by > y1) continue;
      const ids = s.palette.map((state) => {
        let id = index2.get(state);
        if (id === void 0) {
          id = palette.length;
          if (id >= 65535) throw new Error("This area has too many different blocks to read.");
          palette.push(state);
          index2.set(state, id);
        }
        return id;
      });
      for (let i = 0; i < 4096; i++) {
        const id = ids[s.blocks[i]];
        if (id === 0) continue;
        const wy = by + (i >> 8);
        const wz = chunk.cz * 16 + (i >> 4 & 15);
        const wx = chunk.cx * 16 + (i & 15);
        if (wy < y0 || wy > y1 || wz < z0 || wz > z1 || wx < x0 || wx > x1) continue;
        data[wx - x0 + sx * (wz - z0 + sz * (wy - y0))] = id;
      }
    }
    for (const be of chunk.blockEntities) {
      const x = getNumber(be, "x");
      const y = getNumber(be, "y");
      const z3 = getNumber(be, "z");
      if (x === void 0 || y === void 0 || z3 === void 0) continue;
      if (x < x0 || x > x1 || y < y0 || y > y1 || z3 < z0 || z3 > z1) continue;
      const inner = { ...be };
      for (const k of ["x", "y", "z", "id", "keepPacked"]) delete inner[k];
      blockEntities.push({
        id: blockEntityId(getString(be, "id") ?? ""),
        pos: [x - x0, y - y0, z3 - z0],
        data: compoundToJson(inner)
      });
    }
  }
  const centerCol = cxw - x0 + sx * (czw - z0);
  const centerGround = groundCol[centerCol] ?? -1e5;
  const originY = options.center.length === 3 ? Math.floor(options.center[1]) : (centerGround > -1e5 ? centerGround : median(grounds)) + 1;
  const version = versionForDataVersion(maxDataVersion || null);
  const warnings = [];
  if (missing)
    warnings.push(
      `${missing} chunk(s) in the area were never generated or saved and read as empty air: walk there in the game first, or pick a smaller radius.`
    );
  if (incomplete)
    warnings.push(
      `${incomplete} chunk(s) at the edge are not fully generated (no trees or structures yet).`
    );
  if (unreadable) warnings.push(`${unreadable} chunk(s) could not be read and were left as air.`);
  if (unknownIds.size)
    warnings.push(
      `Unknown (modded?) block ids read as air: ${[...unknownIds].slice(0, 10).join(", ")}.`
    );
  if (minDataVersion !== maxDataVersion && minDataVersion !== Infinity)
    warnings.push(
      "Some chunks were last saved by an older Minecraft version; the game upgrades them when you walk there."
    );
  return {
    version: version.id,
    dataVersion: maxDataVersion || null,
    worldMin: [x0, y0, z0],
    size: [sx, sy, sz],
    palette,
    data,
    blockEntities,
    origin: [cxw, originY, czw],
    writable: !missing && !incomplete && !oldFormat && !unreadable,
    warnings
  };
}
function siteFromSchematic(v) {
  const [sx, sy, sz] = v.size;
  const heights = columnHeights(v.palette, v.data, v.size);
  const cx = Math.floor(sx / 2);
  const cz = Math.floor(sz / 2);
  const centerGround = heights.ground[cx + sx * cz] ?? -1;
  const grounds = [...heights.ground].filter((g) => g >= 0);
  const groundY = centerGround >= 0 ? centerGround : grounds.length ? median(grounds) : -1;
  const worldMin = v.worldOrigin ?? [0, 0, 0];
  const version = v.dataVersion ? versionForDataVersion(v.dataVersion) : versionForDataVersion(v.format === "mcedit" ? 1343 : null);
  const warnings = [...v.warnings];
  if (!v.worldOrigin)
    warnings.push(
      "The file does not say where it was copied from: coordinates are relative to its corner."
    );
  return {
    version: version.id,
    dataVersion: v.dataVersion,
    worldMin,
    size: [sx, sy, sz],
    palette: v.palette,
    data: v.data,
    blockEntities: v.blockEntities,
    origin: [worldMin[0] + cx, worldMin[1] + groundY + 1, worldMin[2] + cz],
    writable: false,
    warnings
  };
}

// packages/world/src/writeWorld.ts
import { existsSync as existsSync6, readFileSync as readFileSync5, renameSync as renameSync2, writeFileSync as writeFileSync3 } from "node:fs";
import { cp } from "node:fs/promises";
import { gunzipSync as gunzipSync3, gzipSync as gzipSync2 } from "node:zlib";
import { basename as basename2, dirname, join as join6 } from "node:path";
function safeFolderName(name) {
  return name.replace(/[\\/:*?"<>|]/g, "_").replace(new RegExp("\\p{Cc}", "gu"), "_").replace(/^\.+/, "").trim().slice(0, 80) || "World";
}
function writeAtomic(file, data) {
  const tmp = `${file}.vibeschem-tmp`;
  writeFileSync3(tmp, data);
  renameSync2(tmp, file);
}
async function copyWorld(worldDir, newName) {
  const parent = dirname(worldDir);
  const base = safeFolderName(newName);
  let folder = base;
  for (let i = 2; existsSync6(join6(parent, folder)); i++) folder = `${base} (${i})`;
  const dest = join6(parent, folder);
  await cp(worldDir, dest, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: (src) => basename2(src) !== "session.lock" && !src.endsWith(".vibeschem-tmp")
  });
  const levelFile = join6(dest, "level.dat");
  const raw = readFileSync5(levelFile);
  const gz = raw[0] === 31 && raw[1] === 139;
  const { name: rootName, root } = readNbt(gz ? gunzipSync3(raw) : raw);
  const data = getCompound(root, "Data");
  if (data) data.LevelName = str(newName);
  const bytes = writeNbt(rootName, root);
  writeAtomic(levelFile, gz ? gzipSync2(bytes) : bytes);
  return { path: dest, folder, name: newName };
}
function writeBlocks(worldDir, dimension, changes) {
  const dir = regionDir(worldDir, dimension);
  if (!dir) throw new Error(`This world has no saved ${dimension} chunks.`);
  const byRegion = /* @__PURE__ */ new Map();
  for (const c of changes) {
    const cx = c.x >> 4;
    const cz = c.z >> 4;
    const rkey = `${cx >> 5},${cz >> 5}`;
    let chunks = byRegion.get(rkey);
    if (!chunks) byRegion.set(rkey, chunks = /* @__PURE__ */ new Map());
    const ckey = `${cx},${cz}`;
    let list2 = chunks.get(ckey);
    if (!list2) chunks.set(ckey, list2 = []);
    list2.push(c);
  }
  const external = (cx, cz) => {
    const f = join6(dir, `c.${cx}.${cz}.mcc`);
    return existsSync6(f) ? readFileSync5(f) : null;
  };
  const plans = [];
  for (const [rkey, chunks] of byRegion) {
    const [rx, rz] = rkey.split(",").map(Number);
    const file = join6(dir, `r.${rx}.${rz}.mca`);
    if (!existsSync6(file))
      throw new Error(`Part of the area was never generated (region ${rx}, ${rz}).`);
    const region = RegionFile.parse(readFileSync5(file), rx, rz, external);
    const out = [];
    for (const [ckey, list2] of chunks) {
      const [cx, cz] = ckey.split(",").map(Number);
      const bytes = region.read(cx, cz);
      if (!bytes)
        throw new Error(`Chunk ${cx}, ${cz} was never generated: walk there in the game first.`);
      const chunk = decodeChunk(bytes);
      if (!chunk.complete)
        throw new Error(
          `Chunk ${cx}, ${cz} is not fully generated yet: walk there in the game first.`
        );
      if (chunk.format === "legacy" || chunk.dataVersion < MIN_WRITE_DATA_VERSION)
        throw new Error(
          `Chunk ${cx}, ${cz} was saved by Minecraft 1.13 or older; writing worlds needs 1.14+.`
        );
      out.push({ cx, cz, nbt: applyChanges(chunk, list2) });
    }
    plans.push({ file, region, chunks: out });
  }
  let chunkCount = 0;
  for (const plan of plans) {
    for (const c of plan.chunks) plan.region.write(c.cx, c.cz, c.nbt);
    chunkCount += plan.chunks.length;
    const { region, external: mcc } = plan.region.serialize();
    for (const [name, data] of mcc) writeAtomic(join6(dir, name), data);
    writeAtomic(plan.file, region);
  }
  return { chunks: chunkCount, regions: plans.length, blocks: changes.length };
}

// apps/server/src/assets/augment.ts
var FAMILY_SUFFIXES = [
  "_wall_hanging_sign",
  "_hanging_sign",
  "_wall_sign",
  "_sign",
  "_fence_gate",
  "_pressure_plate",
  "_trapdoor",
  "_stairs",
  "_slab",
  "_wall",
  "_fence",
  "_door",
  "_button",
  "_bars",
  "_chain",
  "_lantern",
  "_wall_torch",
  "_torch",
  "_log",
  "_wood",
  "_leaves",
  "_sapling",
  "_pane",
  "_candle",
  "_bulb",
  "_shelf"
];
function propsFromBlockstate(bs) {
  const values = /* @__PURE__ */ new Map();
  const add = (k, v) => {
    const list2 = values.get(k) ?? [];
    for (const part of v.split("|")) if (!list2.includes(part)) list2.push(part);
    values.set(k, list2);
  };
  const walk = (cond) => {
    for (const [k, v] of Object.entries(cond)) {
      if (k === "OR" || k === "AND") v.forEach(walk);
      else add(k, String(v));
    }
  };
  const b = bs;
  for (const key of Object.keys(b.variants ?? {})) {
    if (!key || key === "normal") continue;
    for (const pair of key.split(",")) {
      const [k, v] = pair.split("=");
      if (k && v !== void 0) add(k, v);
    }
  }
  for (const part of b.multipart ?? []) if (part.when) walk(part.when);
  return [...values.entries()].sort((a, c) => a[0].localeCompare(c[0])).map(([k, v]) => [k, v, 0]);
}
function augmentCatalog(catalog, pack) {
  const added = [];
  const known = catalog.names();
  for (const [name, bs] of Object.entries(pack.blockstates)) {
    if (catalog.has(name)) continue;
    const suffix = FAMILY_SUFFIXES.find((s) => name.endsWith(s));
    const sibling = suffix ? known.find(
      (n) => n.endsWith(suffix) && !FAMILY_SUFFIXES.some((s) => s !== suffix && s.endsWith(suffix) && n.endsWith(s))
    ) : void 0;
    const props = sibling && catalog.propSpec(sibling) || propsFromBlockstate(bs);
    if (catalog.augment(name, props)) added.push(name);
  }
  return added;
}

// apps/server/src/openBrowser.ts
import { spawn } from "node:child_process";
var lastOpened = 0;
function openViewer(url) {
  if (process.env.MSL_NO_BROWSER === "1") return;
  const now = Date.now();
  if (now - lastOpened < 2e4) return;
  lastOpened = now;
  try {
    if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
  }
}

// apps/server/src/render/renderIsometric.ts
import { createCanvas as createCanvas2 } from "@napi-rs/canvas";
function fillPolygon(ctx, pts, fill) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++)
    ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = fill;
  ctx.lineWidth = 0.6;
  ctx.stroke();
}
function shadeHex(hex, k) {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = Math.round((n >> 16 & 255) * k);
  const g = Math.round((n >> 8 & 255) * k);
  const b = Math.round((n & 255) * k);
  return `rgb(${r},${g},${b})`;
}
var defaultColors = (state) => {
  const c = colorFor(state);
  const hex = c.startsWith("#") ? c : "#888888";
  return { top: hex, side: hex };
};
function renderIsometric(volume, colors = defaultColors, maxSize = 1100) {
  const { sizeX: X, sizeY: Y, sizeZ: Z } = volume;
  const span = X + Z;
  let tile = Math.min(
    Math.floor(2 * maxSize / Math.max(1, span)),
    Math.floor(maxSize / Math.max(1, span / 4 + Y / 2)),
    28
  );
  tile = Math.max(2, tile);
  const hw = tile / 2;
  const hh = tile / 4;
  const vh = tile / 2;
  const width = Math.ceil(span * hw) + tile * 2;
  const height = Math.ceil(span * hh + Y * vh) + tile * 2;
  const offsetX = Z * hw + tile;
  const offsetY = Y * vh + tile;
  const canvas = createCanvas2(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#20242c";
  ctx.fillRect(0, 0, width, height);
  const solid = (x, y, z3) => {
    if (x >= X || y >= Y || z3 >= Z) return false;
    const s = volume.palette[volume.getId(x, y, z3)] ?? "";
    return s !== "minecraft:air" && blockShape(s) === "full";
  };
  const colorCache = /* @__PURE__ */ new Map();
  for (let d = 0; d < X + Z - 1; d++) {
    for (let y = 0; y < Y; y++) {
      for (let x = Math.max(0, d - Z + 1); x <= Math.min(X - 1, d); x++) {
        const z3 = d - x;
        const id = volume.getId(x, y, z3);
        if (id === 0) continue;
        if (solid(x + 1, y, z3) && solid(x, y, z3 + 1) && solid(x, y + 1, z3)) continue;
        let c = colorCache.get(id);
        if (!c) {
          const base = colors(volume.palette[id]);
          c = { top: base.top, left: shadeHex(base.side, 0.8), right: shadeHex(base.side, 0.62) };
          colorCache.set(id, c);
        }
        const sx = (x - z3) * hw + offsetX;
        const sy = (x + z3) * hh - y * vh + offsetY;
        if (!solid(x, y + 1, z3))
          fillPolygon(
            ctx,
            [
              [sx, sy - hh],
              [sx + hw, sy],
              [sx, sy + hh],
              [sx - hw, sy]
            ],
            c.top
          );
        if (!solid(x, y, z3 + 1))
          fillPolygon(
            ctx,
            [
              [sx - hw, sy],
              [sx, sy + hh],
              [sx, sy + hh + vh],
              [sx - hw, sy + vh]
            ],
            c.left
          );
        if (!solid(x + 1, y, z3))
          fillPolygon(
            ctx,
            [
              [sx + hw, sy],
              [sx, sy + hh],
              [sx, sy + hh + vh],
              [sx + hw, sy + vh]
            ],
            c.right
          );
      }
    }
  }
  return canvas.toBuffer("image/png");
}

// apps/server/src/core/edits.ts
var EditError = class extends Error {
};
function locate(spec, id) {
  const search = (list2) => {
    for (let i = 0; i < list2.length; i++) {
      const op = list2[i];
      if (op.id === id) return { list: list2, index: i };
      if (op.type === "group") {
        const hit = search(op.operations);
        if (hit) return hit;
      }
    }
    return null;
  };
  const top = search(spec.operations);
  if (top) return top;
  for (const comp of Object.values(spec.components ?? {})) {
    const hit = search(comp.operations);
    if (hit) return hit;
  }
  return null;
}
function allIds(spec) {
  const ids = [];
  const walk = (list2) => {
    for (const op of list2) {
      if (op.id) ids.push(op.id);
      if (op.type === "group") walk(op.operations);
    }
  };
  walk(spec.operations);
  for (const c of Object.values(spec.components ?? {})) walk(c.operations);
  return ids;
}
function need(spec, id) {
  const loc = locate(spec, id);
  if (!loc) {
    const ids = allIds(spec);
    throw new EditError(
      `No operation with id "${id}".${ids.length ? ` Known ids: ${ids.slice(0, 60).join(", ")}` : " Operations have no ids; use patch or add ids."}`
    );
  }
  return loc;
}
function applyEdits(input, edits) {
  const spec = structuredClone(input);
  for (const edit of edits) {
    switch (edit.op) {
      case "add": {
        if (edit.after || edit.before) {
          const loc = need(spec, edit.after ?? edit.before);
          loc.list.splice(loc.index + (edit.after ? 1 : 0), 0, ...edit.operations);
        } else if (edit.into) {
          const loc = need(spec, edit.into);
          const target = loc.list[loc.index];
          if (target.type !== "group") throw new EditError(`"${edit.into}" is not a group.`);
          target.operations.push(...edit.operations);
        } else {
          spec.operations.push(...edit.operations);
        }
        break;
      }
      case "replace": {
        const loc = need(spec, edit.id);
        loc.list[loc.index] = edit.with;
        break;
      }
      case "update": {
        const loc = need(spec, edit.id);
        const merged = { ...loc.list[loc.index] };
        for (const [k, v] of Object.entries(edit.set)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        loc.list[loc.index] = merged;
        break;
      }
      case "remove": {
        for (const id of edit.ids) {
          const loc = need(spec, id);
          loc.list.splice(loc.index, 1);
        }
        break;
      }
      case "palette": {
        spec.palette ??= {};
        for (const [k, v] of Object.entries(edit.set)) {
          if (v === null) delete spec.palette[k];
          else spec.palette[k] = v;
        }
        break;
      }
      case "component": {
        spec.components ??= {};
        if (edit.set === null) delete spec.components[edit.name];
        else spec.components[edit.name] = edit.set;
        break;
      }
      case "meta": {
        Object.assign(spec, edit.set);
        break;
      }
      case "circuit": {
        if (edit.set === null) {
          delete spec.circuit;
          break;
        }
        const c = { ...spec.circuit ?? {} };
        for (const key of ["inputs", "outputs"]) {
          const patch = edit.set[key];
          if (!patch) continue;
          const merged = { ...c[key] ?? {} };
          for (const [name, io] of Object.entries(patch)) {
            if (io === null) delete merged[name];
            else merged[name] = io;
          }
          c[key] = merged;
        }
        if (edit.set.tests) {
          const tests = [...c.tests ?? []];
          for (const t of edit.set.tests) {
            const k = tests.findIndex((x) => x.name === t.name);
            if ("remove" in t) {
              if (k < 0) throw new EditError(`circuit: no test named "${t.name}" to remove.`);
              tests.splice(k, 1);
            } else if (k >= 0) tests[k] = t;
            else tests.push(t);
          }
          c.tests = tests;
        }
        if (edit.set.settleTicks !== void 0) {
          if (edit.set.settleTicks === null) delete c.settleTicks;
          else c.settleTicks = edit.set.settleTicks;
        }
        spec.circuit = c;
        break;
      }
      default:
        throw new EditError(`Unknown edit op "${edit.op}".`);
    }
  }
  return spec;
}

// apps/server/src/core/SiteStore.ts
import { randomBytes } from "node:crypto";
import {
  existsSync as existsSync7,
  mkdirSync as mkdirSync2,
  readdirSync as readdirSync2,
  readFileSync as readFileSync6,
  renameSync as renameSync3,
  writeFileSync as writeFileSync4
} from "node:fs";
import { join as join7 } from "node:path";
import { gunzipSync as gunzipSync4, gzipSync as gzipSync3 } from "node:zlib";
var ID = /^site_[a-z0-9]{8,32}$/;
var SiteStore = class {
  root = appDir("sites");
  cache = null;
  save(volume, source, name) {
    const id = `site_${randomBytes(6).toString("hex")}`;
    const dir = join7(this.root, id);
    mkdirSync2(dir, { recursive: true });
    let blocks2 = 0;
    for (let i = 0; i < volume.data.length; i++) if (volume.data[i] !== 0) blocks2++;
    const info = {
      id,
      name,
      kind: source.kind,
      version: volume.version,
      size: volume.size,
      worldMin: volume.worldMin,
      origin: volume.origin,
      writable: volume.writable && source.kind === "world",
      blocks: blocks2,
      createdAt: Date.now(),
      ...source.kind === "world" ? { world: source.worldName, dimension: source.dimension } : { file: source.filename }
    };
    const file = {
      info,
      source,
      version: volume.version,
      dataVersion: volume.dataVersion,
      worldMin: volume.worldMin,
      size: volume.size,
      origin: volume.origin,
      writable: info.writable,
      warnings: volume.warnings,
      palette: volume.palette,
      blockEntities: volume.blockEntities
    };
    const data = volume.data;
    writeFileSync4(
      join7(dir, "blocks.bin"),
      gzipSync3(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { level: 6 })
    );
    writeFileSync4(join7(dir, "site.json.tmp"), JSON.stringify(file));
    renameSync3(join7(dir, "site.json.tmp"), join7(dir, "site.json"));
    const site = { ...volume, writable: info.writable, info, source };
    this.cache = { id, site };
    return site;
  }
  get(id) {
    if (!ID.test(id)) return null;
    if (this.cache?.id === id) return this.cache.site;
    const dir = join7(this.root, id);
    if (!existsSync7(join7(dir, "site.json"))) return null;
    const file = JSON.parse(readFileSync6(join7(dir, "site.json"), "utf8"));
    const raw = gunzipSync4(readFileSync6(join7(dir, "blocks.bin")));
    const data = new Uint16Array(raw.length / 2);
    for (let i = 0; i < data.length; i++) data[i] = raw.readUInt16LE(i * 2);
    const site = {
      version: file.version,
      dataVersion: file.dataVersion,
      worldMin: file.worldMin,
      size: file.size,
      palette: file.palette,
      data,
      blockEntities: file.blockEntities,
      origin: file.origin,
      writable: file.writable,
      warnings: file.warnings,
      info: file.info,
      source: file.source
    };
    this.cache = { id, site };
    return site;
  }
  list() {
    const out = [];
    for (const id of existsSync7(this.root) ? readdirSync2(this.root) : []) {
      if (!ID.test(id)) continue;
      try {
        const file = JSON.parse(readFileSync6(join7(this.root, id, "site.json"), "utf8"));
        out.push(file.info);
      } catch {
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }
};

// apps/server/src/core/sites.ts
function specMin(site) {
  return [
    site.worldMin[0] - site.origin[0],
    site.worldMin[1] - site.origin[1],
    site.worldMin[2] - site.origin[2]
  ];
}
function toCompileSite(site) {
  return {
    version: site.version,
    min: specMin(site),
    size: site.size,
    palette: site.palette,
    data: site.data,
    blockEntities: site.blockEntities
  };
}
var NATURAL = /^(stone|granite|diorite|andesite|deepslate|tuff|calcite|dripstone_block|pointed_dripstone|dirt|coarse_dirt|rooted_dirt|podzol|mycelium|grass_block|mud|clay|gravel|sand|red_sand|sandstone|red_sandstone|terracotta|.+_terracotta|snow|snow_block|powder_snow|ice|packed_ice|blue_ice|water|lava|bedrock|obsidian|magma_block|netherrack|soul_sand|soul_soil|basalt|blackstone|end_stone|moss_block|moss_carpet|.+_ore|raw_.+_block|amethyst_block|budding_amethyst|.+amethyst_bud|amethyst_cluster|.+_log|.+_wood|.+_leaves|.+_stem|.+_hyphae|.+_mushroom_block|mushroom_stem|vine|.+_vines|.+_vines_plant|cave_vines.*|glow_lichen|short_grass|grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|.+_dry_grass|.+_sapling|.+_tulip|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers|leaf_litter|sugar_cane|kelp|kelp_plant|seagrass|tall_seagrass|lily_pad|cactus|pumpkin|melon|sweet_berry_bush|bamboo|cocoa|brown_mushroom|red_mushroom|bee_nest|mangrove_roots|muddy_mangrove_roots|hanging_roots|spore_blossom|azalea|flowering_azalea|big_dripleaf.*|small_dripleaf|sculk.*|cobweb|bubble_column|crimson_.+|warped_.+|nether_.+|.+coral.*|sea_pickle|infested_.+|suspicious_.+|packed_mud|cave_air|void_air|air)$/;
function terrainReport(site, view, opts = {}) {
  const [sx, sy, sz] = site.size;
  const min = specMin(site);
  const h = columnHeights(view.palette, view.data, site.size);
  const classes = view.palette.map((s) => terrainClass(blockNameOf(s)));
  const tree2 = new Uint8Array(sx * sz);
  const tops = /* @__PURE__ */ new Map();
  const unnatural = /* @__PURE__ */ new Map();
  let ux0 = Infinity;
  let ux1 = -Infinity;
  let uz0 = Infinity;
  let uz1 = -Infinity;
  let trees = 0;
  const treeKinds = /* @__PURE__ */ new Set();
  for (let z3 = 0; z3 < sz; z3++)
    for (let x = 0; x < sx; x++) {
      const col = x + sx * z3;
      const g = h.ground[col];
      const t = h.top[col];
      if (t > g) {
        for (let y = g + 1; y <= t; y++)
          if (classes[view.data[x + sx * (z3 + sz * y)]] === "tree") {
            tree2[col] = 1;
            break;
          }
      }
      if (g >= 0) {
        const name = blockNameOf(
          view.palette[view.data[x + sx * (z3 + sz * g)]]
        );
        const above = g + 1 < sy ? view.palette[view.data[x + sx * (z3 + sz * (g + 1))]] : "";
        const key = h.water[col] > g ? "water" : name;
        tops.set(key, (tops.get(key) ?? 0) + 1);
        const aboveName = above ? blockNameOf(above) : "";
        if (/_(log|stem)$/.test(aboveName)) {
          trees++;
          treeKinds.add(aboveName);
        }
      }
    }
  for (let i = 0; i < view.data.length; i++) {
    const id = view.data[i];
    if (id === 0) continue;
    const name = blockNameOf(view.palette[id]);
    if (NATURAL.test(name)) continue;
    unnatural.set(name, (unnatural.get(name) ?? 0) + 1);
    const x = i % sx;
    const z3 = Math.floor(i / sx) % sz;
    ux0 = Math.min(ux0, x);
    ux1 = Math.max(ux1, x);
    uz0 = Math.min(uz0, z3);
    uz1 = Math.max(uz1, z3);
  }
  const groundSpec = (col) => h.ground[col] + min[1];
  const grounds = [];
  let waterCols = 0;
  for (let col = 0; col < sx * sz; col++) {
    if (h.ground[col] >= 0) grounds.push(groundSpec(col));
    if (h.water[col] > h.ground[col]) waterCols++;
  }
  const sorted = [...grounds].sort((a, b) => a - b);
  const median2 = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const centerCol = -min[0] + sx * -min[2];
  const columns = sx * sz;
  const pct = (n) => `${Math.round(n / columns * 100)}%`;
  const lines = [];
  const src = site.source.kind === "world" ? `world "${site.source.worldName}" (${site.source.dimension})` : `schematic ${site.source.filename}`;
  lines.push(
    `Site ${site.info.id} "${site.info.name}" \xB7 ${src} \xB7 Minecraft ${site.version}${site.writable ? "" : " \xB7 read-only (exports only)"}`
  );
  lines.push(
    `Coordinates: BuildSpec (0,0,0) = world (${site.origin.join(", ")}); world = spec + (${site.origin.join(", ")}). y = 0 is the block above the ground at the centre.`
  );
  lines.push(
    `Area (spec): x ${min[0]}..${min[0] + sx - 1}, y ${min[1]}..${min[1] + sy - 1}, z ${min[2]}..${min[2] + sz - 1} (${sx}\xD7${sy}\xD7${sz}). Blocks outside it can't be built.`
  );
  if (sorted.length)
    lines.push(
      `Ground (spec y of the top ground block): lowest ${sorted[0]}, highest ${sorted[sorted.length - 1]}, median ${median2}; at the centre ${h.ground[centerCol] >= 0 ? groundSpec(centerCol) : "none"}.`
    );
  const topList = [...tops.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, c]) => `${n} ${pct(c)}`).join(", ");
  lines.push(
    `Surface: ${topList || "\u2014"}${waterCols ? ` \xB7 water over ${pct(waterCols)} of the area` : ""}.`
  );
  lines.push(
    `Trees: ${trees}${treeKinds.size ? ` (${[...treeKinds].slice(0, 5).join(", ")})` : ""}.`
  );
  if (unnatural.size) {
    const list2 = [...unnatural.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, c]) => `${n} \xD7${c}`).join(", ");
    lines.push(
      `Not natural (existing builds, paths, villages?): ${list2} \u2014 within x ${ux0 + min[0]}..${ux1 + min[0]}, z ${uz0 + min[2]}..${uz1 + min[2]}.`
    );
  }
  const grid = { sx, sz, ground: h.ground, water: h.water, tree: tree2 };
  const spots = flatSpots(grid);
  if (spots.length)
    lines.push(
      `Flattest open spots (height varies \u22641, no water or trees): ${spots.map(
        (s) => `${s.w}\xD7${s.w} centred at (${s.x + min[0]}, ${s.y + min[1] + 1}, ${s.z + min[2]})`
      ).join("; ")}.`
    );
  let x0 = 0;
  let x1 = sx - 1;
  let z0 = 0;
  let z1 = sz - 1;
  if (opts.from && opts.to) {
    x0 = Math.max(0, Math.min(opts.from[0], opts.to[0]) - min[0]);
    x1 = Math.min(sx - 1, Math.max(opts.from[0], opts.to[0]) - min[0]);
    z0 = Math.max(0, Math.min(opts.from[2], opts.to[2]) - min[2]);
    z1 = Math.min(sz - 1, Math.max(opts.from[2], opts.to[2]) - min[2]);
  }
  const span = Math.max(x1 - x0 + 1, z1 - z0 + 1);
  const step = Math.max(1, opts.step ?? Math.ceil(span / 24));
  const header = ["       x"];
  for (let x = x0; x <= x1; x += step) header.push(String(x + min[0]).padStart(5));
  lines.push("");
  lines.push(
    `Height map: spec y of the ground every ${step} block(s); rows z north\u2192south, columns x west\u2192east; ~ water above, T tree.`
  );
  lines.push(header.join(""));
  for (let z3 = z0; z3 <= z1; z3 += step) {
    let row = `z${String(z3 + min[2]).padStart(5)}  `;
    for (let x = x0; x <= x1; x += step) {
      const col = x + sx * z3;
      const g = h.ground[col];
      const mark = h.water[col] > g ? "~" : tree2[col] ? "T" : " ";
      row += (g >= 0 ? `${g + min[1]}${mark}` : `?${mark}`).padStart(5);
    }
    lines.push(row);
  }
  if (site.warnings.length) lines.push("", `Notes: ${site.warnings.join(" ")}`);
  return lines.join("\n");
}
function flatSpots(g) {
  const out = [];
  const overlaps = (x, z3, w) => out.some((o) => Math.abs(o.x - x) * 2 < o.w + w && Math.abs(o.z - z3) * 2 < o.w + w);
  for (const w of [31, 21, 15, 9]) {
    if (w > g.sx || w > g.sz) continue;
    const half = Math.floor(w / 2);
    const stride = Math.max(1, Math.floor(w / 4));
    let best = null;
    for (let cz = half; cz < g.sz - half; cz += stride)
      for (let cx = half; cx < g.sx - half; cx += stride) {
        if (overlaps(cx, cz, w)) continue;
        let lo = Infinity;
        let hi = -Infinity;
        let ok = true;
        for (let z3 = cz - half; z3 <= cz + half && ok; z3++)
          for (let x = cx - half; x <= cx + half; x++) {
            const col = x + g.sx * z3;
            const y = g.ground[col];
            if (y < 0 || g.water[col] > y || g.tree[col]) {
              ok = false;
              break;
            }
            if (y < lo) lo = y;
            if (y > hi) hi = y;
          }
        if (!ok || hi - lo > 1) continue;
        const d = Math.hypot(cx - g.sx / 2, cz - g.sz / 2);
        if (!best || d < best.score) best = { x: cx, z: cz, y: hi, score: d };
      }
    if (best) out.push({ x: best.x, y: best.y, z: best.z, w });
    if (out.length >= 3) break;
  }
  return out;
}
function siteChanges(result, site) {
  const v = result.volume;
  const changed = result.site?.changed;
  if (!changed) return [];
  const beAfter = new Map(v.blockEntities.map((be) => [v.index(...be.pos), be.data]));
  const beBefore = new Map(
    site.blockEntities.map((be) => [
      be.pos[0] + site.size[0] * (be.pos[2] + site.size[2] * be.pos[1]),
      be.data
    ])
  );
  const out = [];
  let i = 0;
  for (let y = 0; y < v.sizeY; y++)
    for (let z3 = 0; z3 < v.sizeZ; z3++)
      for (let x = 0; x < v.sizeX; x++, i++) {
        if (!changed[i]) continue;
        const after = beAfter.get(i);
        const before = beBefore.get(i);
        out.push({
          pos: [site.worldMin[0] + x, site.worldMin[1] + y, site.worldMin[2] + z3],
          state: v.palette[v.data[i]],
          ...after ? { nbt: after } : {},
          before: site.palette[site.data[i]],
          ...before ? { beforeNbt: before } : {}
        });
      }
  return out;
}
function changedBounds(result) {
  const v = result.volume;
  const changed = result.site?.changed;
  if (!changed) return null;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  let i = 0;
  for (let y = 0; y < v.sizeY; y++)
    for (let z3 = 0; z3 < v.sizeZ; z3++)
      for (let x = 0; x < v.sizeX; x++, i++) {
        if (!changed[i]) continue;
        if (x < lo[0]) lo[0] = x;
        if (y < lo[1]) lo[1] = y;
        if (z3 < lo[2]) lo[2] = z3;
        if (x > hi[0]) hi[0] = x;
        if (y > hi[1]) hi[1] = y;
        if (z3 > hi[2]) hi[2] = z3;
      }
  return lo[0] === Infinity ? null : { lo, hi };
}

// apps/server/src/core/BuildService.ts
var UserError = class extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
  status;
};
var augmented = /* @__PURE__ */ new Set();
var VIEWER_RECONNECT_MS = 4e3;
var BuildService = class {
  constructor(store, assets, hub, capture, config, sites = new SiteStore()) {
    this.store = store;
    this.assets = assets;
    this.hub = hub;
    this.capture = capture;
    this.config = config;
    this.sites = sites;
  }
  store;
  assets;
  hub;
  capture;
  config;
  sites;
  current = null;
  volumeCache = null;
  changesCache = null;
  feedbackSeq = 0;
  worldPaths = /* @__PURE__ */ new Map();
  /** Reopen the last project so the viewer shows it right away. */
  async init() {
    const id = this.store.currentId ?? this.store.list()[0]?.id;
    if (!id) return;
    try {
      await this.open(id, false);
    } catch {
    }
  }
  async compile(spec) {
    const version = resolveVersion(spec.minecraftVersion);
    if (version && blockDataIsOlder(version) && !augmented.has(version.id)) {
      try {
        const pack = await this.assets.ensure(assetVersionFor(version));
        augmentCatalog(getCatalog(version), pack.data);
        augmented.add(version.id);
      } catch {
      }
    }
    const siteId = spec?.site?.id;
    const site = typeof siteId === "string" ? this.sites.get(siteId) : null;
    try {
      return {
        ok: true,
        result: compileBuildSpec(spec, {
          scriptRunner: nodeScriptRunner,
          ...site ? { site: toCompileSite(site) } : {}
        })
      };
    } catch (error) {
      if (error instanceof BuildSpecError) return { ok: false, errors: error.errors };
      throw error;
    }
  }
  activate(project, record, result) {
    const build = {
      project,
      record,
      result,
      buildId: `${project.id}@${record.n}`,
      assetVersion: assetVersionFor(result.version)
    };
    this.current = build;
    this.volumeCache = null;
    this.changesCache = null;
    this.store.currentId = project.id;
    this.hub.broadcast({
      type: "build",
      buildId: build.buildId,
      projectId: project.id,
      n: record.n
    });
    void this.assets.ensure(build.assetVersion).catch(() => void 0);
    return build;
  }
  async commit(spec, label2, newProject) {
    this.hub.broadcast({ type: "compiling", label: label2 });
    const compiled = await this.compile(spec);
    if (!compiled.ok) {
      this.hub.broadcast({ type: "build-error", errors: compiled.errors });
      return compiled;
    }
    const result = compiled.result;
    const project = newProject || !this.current ? this.store.create(spec.name, spec.minecraftVersion) : this.current.project;
    const record = this.store.addVersion(project.id, {
      label: label2,
      createdAt: Date.now(),
      spec: result.spec,
      blockCount: result.blockCount,
      size: [result.volume.sizeX, result.volume.sizeY, result.volume.sizeZ]
    });
    const build = this.activate(this.store.get(project.id), record, result);
    if (newProject) this.hub.broadcast({ type: "projects" });
    return { ok: true, build };
  }
  create(spec, opts = {}) {
    const s = spec;
    return this.commit(s, opts.label ?? "Initial build", opts.newProject ?? true);
  }
  async edit(opts) {
    const cur = this.requireCurrent();
    let spec = cur.record.spec;
    try {
      if (opts.edits?.length) spec = applyEdits(spec, opts.edits);
      if (opts.patch?.length)
        spec = jsonpatch.applyPatch(structuredClone(spec), opts.patch, true, false).newDocument;
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
    }
    return this.commit(spec, opts.label ?? "Edit", false);
  }
  async restore(n) {
    const cur = this.requireCurrent();
    const record = this.store.getVersion(cur.project.id, n);
    return this.commit(record.spec, `Restored v${n}`, false);
  }
  /** Try the build in another Minecraft version; applied only when every block exists there. */
  async changeVersion(version, apply) {
    const cur = this.requireCurrent();
    const spec = { ...cur.record.spec, minecraftVersion: version };
    if (!apply) {
      const compiled = await this.compile(spec);
      return compiled.ok ? { ok: true, build: cur } : compiled;
    }
    return this.commit(spec, `Minecraft ${version}`, false);
  }
  async open(projectId, broadcastProjects = true) {
    const latest = this.store.latestVersion(projectId);
    if (!latest) throw new UserError(`Project ${projectId} has no builds yet.`, 404);
    const compiled = await this.compile(latest.spec);
    if (!compiled.ok)
      throw new UserError(
        `The latest version no longer compiles: ${compiled.errors.join("; ")}`,
        422
      );
    const build = this.activate(this.store.get(projectId), latest, compiled.result);
    if (broadcastProjects) this.hub.broadcast({ type: "projects" });
    return build;
  }
  requireCurrent() {
    if (!this.current) throw new UserError("There is no build yet. Create one first.", 409);
    return this.current;
  }
  header() {
    const b = this.current;
    if (!b) return null;
    const v = b.result.volume;
    return {
      buildId: b.buildId,
      projectId: b.project.id,
      n: b.record.n,
      name: b.record.spec.name,
      ...b.record.spec.description ? { description: b.record.spec.description } : {},
      minecraftVersion: b.result.version.id,
      assetVersion: b.assetVersion,
      size: [v.sizeX, v.sizeY, v.sizeZ],
      origin: v.origin,
      anchor: b.result.anchor,
      palette: v.palette,
      blockCount: b.result.blockCount,
      warnings: b.result.warnings,
      compileMs: b.result.compileMs,
      createdAt: b.record.createdAt,
      ...(() => {
        const site = this.currentSite();
        return site && b.result.site ? { site: { ...site.info, changes: b.result.site.changes } } : {};
      })()
    };
  }
  /** The site the current build stands on, if any. */
  currentSite() {
    const id = this.current?.record.spec.site?.id;
    return id ? this.sites.get(id) : null;
  }
  /** Gzipped Uint8 mask (YZX) of the cells the build changes on its site. */
  changesGz() {
    const b = this.requireCurrent();
    const changed = b.result.site?.changed;
    if (!changed) throw new UserError("This build is not on a site.", 404);
    if (this.changesCache?.buildId !== b.buildId)
      this.changesCache = { buildId: b.buildId, gz: gzipSync4(Buffer.from(changed), { level: 4 }) };
    return this.changesCache.gz;
  }
  /** Gzipped Uint16 palette indices (YZX), cached per build. */
  volumeGz() {
    const b = this.requireCurrent();
    if (this.volumeCache?.buildId !== b.buildId) {
      const data = b.result.volume.data;
      this.volumeCache = {
        buildId: b.buildId,
        gz: gzipSync4(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { level: 4 })
      };
    }
    return this.volumeCache.gz;
  }
  /** What is at a spec position, and which operation put it there. */
  inspectAt(pos) {
    const b = this.requireCurrent();
    const v = b.result.volume;
    const lx = pos[0] - v.origin[0];
    const ly = pos[1] - v.origin[1];
    const lz = pos[2] - v.origin[2];
    if (!v.inBounds(lx, ly, lz)) return { pos, state: "minecraft:air", source: null };
    const i = v.index(lx, ly, lz);
    const state = v.palette[v.data[i]] ?? "minecraft:air";
    const prov = v.prov[i];
    return { pos, state, source: prov ? b.result.provTable[prov] ?? null : null };
  }
  /**
   * Text slices of a region (spec coordinates), one character per block with a legend — a precise
   * way for Claude to read what is where.
   */
  inspectRegion(from, to, axis2 = "y", maxChars = 12e3) {
    const b = this.requireCurrent();
    const v = b.result.volume;
    const lo = [
      Math.min(from[0], to[0]),
      Math.min(from[1], to[1]),
      Math.min(from[2], to[2])
    ];
    const hi = [
      Math.max(from[0], to[0]),
      Math.max(from[1], to[1]),
      Math.max(from[2], to[2])
    ];
    const glyphs = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#$%&*+=?@^~<>/|";
    const legend = /* @__PURE__ */ new Map();
    const sources = /* @__PURE__ */ new Map();
    const glyph = (state) => {
      if (state === "minecraft:air") return ".";
      let g = legend.get(state);
      if (!g) {
        g = glyphs[legend.size] ?? "!";
        legend.set(state, g);
      }
      return g;
    };
    const lines = [];
    const get = (x, y, z3) => {
      const lx = x - v.origin[0];
      const ly = y - v.origin[1];
      const lz = z3 - v.origin[2];
      if (!v.inBounds(lx, ly, lz)) return ".";
      const i = v.index(lx, ly, lz);
      const state = v.palette[v.data[i]] ?? "minecraft:air";
      const p = v.prov[i];
      if (p && state !== "minecraft:air") {
        const src = b.result.provTable[p] ?? "";
        const set = sources.get(src) ?? /* @__PURE__ */ new Set();
        set.add(blockNameOf(state));
        sources.set(src, set);
      }
      return glyph(state);
    };
    if (axis2 === "y") {
      for (let y = hi[1]; y >= lo[1]; y--) {
        lines.push(`y=${y}  (rows z=${lo[2]}..${hi[2]}, columns x=${lo[0]}..${hi[0]})`);
        for (let z3 = lo[2]; z3 <= hi[2]; z3++) {
          let row = "";
          for (let x = lo[0]; x <= hi[0]; x++) row += get(x, y, z3);
          lines.push(`${String(z3).padStart(5)} ${row}`);
        }
      }
    } else if (axis2 === "z") {
      for (let z3 = lo[2]; z3 <= hi[2]; z3++) {
        lines.push(`z=${z3}  (rows y=${hi[1]}..${lo[1]} top-down, columns x=${lo[0]}..${hi[0]})`);
        for (let y = hi[1]; y >= lo[1]; y--) {
          let row = "";
          for (let x = lo[0]; x <= hi[0]; x++) row += get(x, y, z3);
          lines.push(`${String(y).padStart(5)} ${row}`);
        }
      }
    } else {
      for (let x = lo[0]; x <= hi[0]; x++) {
        lines.push(`x=${x}  (rows y=${hi[1]}..${lo[1]} top-down, columns z=${lo[2]}..${hi[2]})`);
        for (let y = hi[1]; y >= lo[1]; y--) {
          let row = "";
          for (let z3 = lo[2]; z3 <= hi[2]; z3++) row += get(x, y, z3);
          lines.push(`${String(y).padStart(5)} ${row}`);
        }
      }
    }
    let body = lines.join("\n");
    if (body.length > maxChars)
      body = `${body.slice(0, maxChars)}
\u2026 (truncated: inspect a smaller region)`;
    const legendText = [...legend.entries()].map(([s, g]) => `${g} = ${s.replace("minecraft:", "")}`).join("\n");
    const srcText = [...sources.entries()].slice(0, 30).map(([src, names]) => `${src}: ${[...names].slice(0, 6).join(", ")}`).join("\n");
    return `Legend (. = air):
${legendText}

Placed by:
${srcText}

${body}`;
  }
  // ---------------------------------------------------------------- feedback
  feedback() {
    const b = this.current;
    return b ? this.store.feedback(b.project.id) : [];
  }
  saveFeedback(items) {
    const b = this.requireCurrent();
    this.store.saveFeedback(b.project.id, items);
    this.hub.broadcast({ type: "feedback", items });
  }
  addFeedback(input) {
    const b = this.requireCurrent();
    let source;
    let block;
    if (input.pos) {
      const hit = this.inspectAt(input.pos);
      source = hit.source ?? void 0;
      block = hit.state;
    }
    const item = {
      id: `fb${Date.now().toString(36)}${(++this.feedbackSeq).toString(36)}`,
      createdAt: Date.now(),
      status: "open",
      kind: input.kind ?? "note",
      text: input.text.slice(0, 2e3),
      n: b.record.n,
      ...input.pos ? { pos: input.pos } : {},
      ...input.region ? { region: input.region } : {},
      ...block ? { block } : {},
      ...source ? { source } : {},
      ...input.targetVersion ? { targetVersion: input.targetVersion } : {}
    };
    this.saveFeedback([...this.feedback(), item]);
    return item;
  }
  resolveFeedback(ids, reply) {
    const items = this.feedback().map(
      (f) => ids.includes(f.id) ? { ...f, status: "resolved", resolvedAt: Date.now(), ...reply ? { reply } : {} } : f
    );
    this.saveFeedback(items);
    return items.filter((f) => ids.includes(f.id));
  }
  deleteFeedback(id) {
    this.saveFeedback(this.feedback().filter((f) => f.id !== id));
  }
  // ---------------------------------------------------------------- export
  formats() {
    const b = this.requireCurrent();
    return formatsFor(b.result.version);
  }
  export(format) {
    const b = this.requireCurrent();
    const base = {
      name: b.record.spec.name,
      version: b.result.version,
      ...b.record.spec.description ? { description: b.record.spec.description } : {}
    };
    const site = this.currentSite();
    if (format === "datapack") return this.datapackExport(this.datapack());
    if (!site || !b.result.site)
      return exportBuild(format, { ...base, volume: b.result.volume, anchor: b.result.anchor });
    const bounds = changedBounds(b.result);
    if (!bounds)
      throw new UserError("Nothing on the site has changed yet: there is nothing to export.");
    let volume = b.result.volume.crop(bounds.lo, bounds.hi);
    const mask2 = cropMask(b.result, bounds);
    if (format === "materials") {
      const data = volume.data.map((id, i) => mask2[i] ? id : 0);
      volume = new BlockVolume(
        volume.sizeX,
        volume.sizeY,
        volume.sizeZ,
        volume.origin,
        volume.palette,
        data,
        volume.prov,
        volume.blockEntities
      );
    }
    const anchor = [-volume.origin[0], -volume.origin[1], -volume.origin[2]];
    const worldMin = [
      site.origin[0] + volume.origin[0],
      site.origin[1] + volume.origin[1],
      site.origin[2] + volume.origin[2]
    ];
    const out = exportBuild(format, {
      ...base,
      volume,
      anchor,
      worldMin,
      ...format === "nbt" ? { mask: mask2 } : {}
    });
    const where = `world ${worldMin.join(" ")}`;
    const hint = {
      schem: `WorldEdit: //schem load ${out.filename.replace(/\.schem$/, "")} then //paste -o puts it back at ${where} (its first corner).`,
      schem3: `WorldEdit: //schem load ${out.filename.replace(/\.schem$/, "")} then //paste -o puts it back at ${where} (its first corner).`,
      schematic: `WorldEdit: //schematic load ${out.filename.replace(/\.schematic$/, "")} then //paste -o puts it back at ${where}.`,
      litematic: `Litematica: place the schematic with its origin at ${where}, paste with "Replace: All".`,
      nbt: `Only the changed blocks are in the file. /place template <its id> ${worldMin.join(" ")} (1.19+) or a structure block at ${where}.`
    };
    return {
      ...out,
      warnings: [...hint[format] ? [hint[format]] : [], ...out.warnings]
    };
  }
  /** The current build as a vanilla data pack: on a site at its world position, else where you stand. */
  datapack() {
    const b = this.requireCurrent();
    return this.datapackWithId(`${b.record.spec.name}_v${b.record.n}`);
  }
  datapackExport(pack) {
    return {
      buffer: pack.zip,
      filename: `${pack.folder}.zip`,
      mime: "application/zip",
      warnings: [
        `In the game: put the .zip in the world's datapacks folder, /reload, then /function ${pack.functionId}/build (undo: /function ${pack.functionId}/undo).`,
        ...pack.warnings
      ]
    };
  }
  /**
   * Write the data pack into a world's datapacks folder (the site's world, or `worldId`). Only
   * adds a new folder: nothing in the world changes until the player runs the function.
   */
  installDatapack(worldId2) {
    const site = this.currentSite();
    let worldPath;
    if (worldId2) worldPath = this.worldPath(worldId2);
    else if (site?.source.kind === "world") worldPath = site.source.worldPath;
    if (!worldPath)
      throw new UserError(
        "Which world? Pass a world id from the worlds list (or build on a site)."
      );
    if (!existsSync8(join8(worldPath, "level.dat")))
      throw new UserError(`The world folder ${worldPath} is gone.`, 404);
    let pack = this.datapack();
    const base = pack.folder;
    let folder = base;
    for (let n = 2; existsSync8(join8(worldPath, "datapacks", folder)); n++) {
      folder = `${base}_${n}`;
      const b = this.requireCurrent();
      pack = this.datapackWithId(`${b.record.spec.name}_v${b.record.n}_${n}`);
    }
    const dest = join8(worldPath, "datapacks", folder);
    for (const [path2, data] of pack.files) {
      const file = join8(dest, ...path2.split("/"));
      mkdirSync3(dirname2(file), { recursive: true });
      writeFileSync5(file, data, { flag: "wx" });
    }
    const world = readWorld(worldPath)?.name ?? worldPath;
    return { path: dest, world, functionId: pack.functionId, warnings: pack.warnings };
  }
  datapackWithId(id) {
    const b = this.requireCurrent();
    const site = this.currentSite();
    if (site && b.result.site) {
      if (!b.result.site.changes)
        throw new UserError("Nothing on the site has changed yet: there is nothing to export.");
      return writeDatapack({
        name: b.record.spec.name,
        version: b.result.version,
        id,
        place: {
          kind: "world",
          dimension: site.source.kind === "world" ? site.source.dimension : OVERWORLD,
          center: site.origin
        },
        changes: siteChanges(b.result, site)
      });
    }
    return writeDatapack({
      name: b.record.spec.name,
      version: b.result.version,
      id,
      place: { kind: "here" },
      changes: datapackChanges(b.result)
    });
  }
  /**
   * A copy of the site's world with the build in it, next to the original in the saves folder.
   * The original world is only read.
   */
  async exportWorldCopy(name) {
    const b = this.requireCurrent();
    const site = this.currentSite();
    if (!site || !b.result.site || site.source.kind !== "world")
      throw new UserError(
        "Only a build on a site imported from a world can be written into a world copy."
      );
    if (!site.writable)
      throw new UserError(
        "This part of the world can't be written back (not fully generated, or saved before Minecraft 1.14): use a schematic or the data pack instead."
      );
    const source = site.source;
    if (!existsSync8(join8(source.worldPath, "level.dat")))
      throw new UserError(`The world folder ${source.worldPath} is gone.`, 404);
    const changes = siteChanges(b.result, site);
    if (!changes.length) throw new UserError("Nothing on the site has changed yet.");
    const spec = b.record.spec.name;
    const fallback = spec.startsWith(source.worldName) ? `${source.worldName} (VibeSchem v${b.record.n})` : `${source.worldName} + ${spec}`;
    const copy = await copyWorld(source.worldPath, (name ?? fallback).slice(0, 80));
    const report = writeBlocks(
      copy.path,
      source.dimension,
      changes.map((c) => ({
        x: c.pos[0],
        y: c.pos[1],
        z: c.pos[2],
        state: c.state,
        ...c.nbt ? { nbt: c.nbt } : {}
      }))
    );
    return { ...copy, chunks: report.chunks, blocks: report.blocks };
  }
  // ---------------------------------------------------------------- sites
  /** Worlds in the player's saves folders (official launcher, Prism, MultiMC, CurseForge, Modrinth). */
  worlds() {
    const list2 = listWorlds(minecraftDir());
    this.worldPaths = new Map(list2.map((w) => [w.id, w.path]));
    return list2.map(worldInfo);
  }
  worldIcon(id) {
    const path2 = this.worldPath(id);
    const icon = join8(path2, "icon.png");
    return existsSync8(icon) ? readFileSync7(icon) : null;
  }
  /** A world id from worlds(), a world name, or (for the MCP tool) a world folder path. */
  worldPath(ref, allowPath = false) {
    if (!this.worldPaths.has(ref)) this.worlds();
    const byId = this.worldPaths.get(ref);
    if (byId) return byId;
    const all = listWorlds(minecraftDir());
    const byName = all.filter(
      (w) => w.name.toLowerCase() === ref.toLowerCase() || w.folder === ref
    );
    if (byName.length === 1) return byName[0].path;
    if (byName.length > 1)
      throw new UserError(
        `Several worlds are called "${ref}": ${byName.map((w) => `${w.id} (${w.launcher})`).join(", ")}. Use the id.`
      );
    if (allowPath && isAbsolute(ref) && existsSync8(join8(ref, "level.dat"))) return resolve2(ref);
    throw new UserError(`No world "${ref}" in the saves folders. Call worlds to list them.`, 404);
  }
  /** Read part of a world and start a new project on it. */
  async importWorldSite(opts) {
    const path2 = this.worldPath(opts.world, opts.allowPath ?? false);
    const world = readWorld(path2);
    if (!world) throw new UserError(`${path2} is not a Minecraft world (no level.dat).`);
    const dimension = opts.dimension ?? (opts.center ? void 0 : world.player?.dimension) ?? (world.dimensions.includes(OVERWORLD) ? OVERWORLD : world.dimensions[0]) ?? OVERWORLD;
    const fromPlayer = world.player && world.player.dimension === dimension ? world.player.pos : null;
    const c = opts.center ?? fromPlayer ?? world.spawn ?? [0, 0];
    const center = c.length >= 3 ? [c[0], c[1], c[2]] : [c[0] ?? 0, c[c.length - 1] ?? 0];
    const radius = Math.min(MAX_SITE_RADIUS, Math.max(4, Math.round(opts.radius ?? 48)));
    let site;
    try {
      site = readWorldSite(path2, {
        center: opts.center ? center : [center[0], center[center.length - 1]],
        radius,
        dimension,
        ...opts.below !== void 0 ? { below: opts.below } : {},
        ...opts.above !== void 0 ? { above: opts.above } : {}
      });
    } catch (error) {
      throw new UserError(error instanceof Error ? error.message : String(error));
    }
    const name = opts.name ?? `${world.name} @ ${site.origin[0]}, ${site.origin[2]}`;
    const stored = this.sites.save(
      site,
      { kind: "world", worldPath: path2, worldName: world.name, dimension, center, radius },
      name
    );
    const outcome = await this.commit(
      { name, minecraftVersion: site.version, site: { id: stored.info.id }, operations: [] },
      "Imported site",
      true
    );
    return { site: stored, outcome };
  }
  /** A schematic file as the site, in a new project. */
  async importSchematicSite(buffer, filename, name) {
    let site;
    try {
      site = siteFromSchematic(readSchematic(buffer, filename));
    } catch (error) {
      throw new UserError(error instanceof Error ? error.message : String(error));
    }
    const title = name ?? filename.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
    const stored = this.sites.save(site, { kind: "schematic", filename }, title);
    const outcome = await this.commit(
      { name: title, minecraftVersion: site.version, site: { id: stored.info.id }, operations: [] },
      "Imported schematic",
      true
    );
    return { site: stored, outcome };
  }
  importSchematicFile(path2, name) {
    if (!existsSync8(path2)) throw new UserError(`No file at ${path2}.`, 404);
    return this.importSchematicSite(readFileSync7(path2), path2, name);
  }
  siteList() {
    return this.sites.list();
  }
  /** The terrain report of the current build's site (as it is now, after the build's changes). */
  terrain(opts = {}) {
    const b = this.requireCurrent();
    const site = this.currentSite();
    if (!site || !b.result.site)
      throw new UserError(
        "The current build is not on a site. Import one first: import_site (a world area) or import a schematic."
      );
    return terrainReport(site, b.result.volume, opts);
  }
  exportTargets() {
    const mc = minecraftDir();
    return [
      {
        id: "worldedit",
        label: "WorldEdit (single player)",
        path: join8(mc, "config", "worldedit", "schematics"),
        exists: existsSync8(join8(mc, "config", "worldedit"))
      },
      {
        id: "litematica",
        label: "Litematica",
        path: join8(mc, "schematics"),
        exists: existsSync8(join8(mc, "schematics")) || existsSync8(join8(mc, "config", "litematica"))
      },
      {
        id: "downloads",
        label: "Downloads",
        path: join8(homedir3(), "Downloads"),
        exists: existsSync8(join8(homedir3(), "Downloads"))
      }
    ];
  }
  saveExport(format, targetId) {
    const target = this.exportTargets().find((t) => t.id === targetId);
    if (!target) throw new UserError(`Unknown destination "${targetId}".`);
    const out = this.export(format);
    mkdirSync3(target.path, { recursive: true });
    const ext = extname(out.filename);
    const stem = out.filename.slice(0, out.filename.length - ext.length);
    let path2 = join8(target.path, out.filename);
    for (let n = 2; existsSync8(path2); n++) path2 = join8(target.path, `${stem} (${n})${ext}`);
    writeFileSync5(path2, out.buffer, { flag: "wx" });
    return { path: path2, warnings: out.warnings };
  }
  // ---------------------------------------------------------------- rendering
  colorSource() {
    const b = this.current;
    const pack = b ? this.assets.peek(b.assetVersion) : void 0;
    if (!pack) return defaultColors;
    const hex = (n) => `#${n.toString(16).padStart(6, "0")}`;
    return (state) => {
      const c = pack.baker.colors(state);
      return c ? { top: hex(c.top), side: hex(c.side) } : defaultColors(state);
    };
  }
  /**
   * Make sure the user has a viewer, reusing the tab that is already open: a tab left open from
   * an earlier session reconnects by itself within a few seconds, so a new tab opens only when
   * none comes back.
   */
  async showViewer(waitMs = 15e3) {
    if (this.hub.count > 0) return true;
    if (await this.hub.waitForClient(VIEWER_RECONNECT_MS)) return true;
    openViewer(`${this.config.baseUrl}/`);
    return this.hub.waitForClient(waitMs);
  }
  /** Real textured views from the open viewer; flat-colour fallback when there is none. */
  async render(opts) {
    const b = this.requireCurrent();
    await this.showViewer();
    if (this.hub.count > 0) {
      try {
        const images = await this.capture.request({
          buildId: b.buildId,
          views: opts.views,
          ...opts.focus ? { focus: opts.focus } : {},
          ...opts.cutY !== void 0 ? { cutY: opts.cutY } : {},
          size: opts.size ?? 720,
          pins: opts.pins ?? true
        });
        return { images, fallback: false };
      } catch (error) {
        const png = renderIsometric(b.result.volume, this.colorSource());
        return {
          images: [{ view: "iso", png }],
          fallback: true,
          note: `Viewer render failed (${error instanceof Error ? error.message : String(error)}); flat-colour isometric fallback.`
        };
      }
    }
    return {
      images: [{ view: "iso", png: renderIsometric(b.result.volume, this.colorSource()) }],
      fallback: true,
      note: "No browser viewer connected; flat-colour isometric fallback."
    };
  }
  focus(from, to, message) {
    this.hub.broadcast({ type: "focus", from, to, ...message ? { message } : {} });
  }
  // ---------------------------------------------------------------- projects
  projects() {
    return this.store.list();
  }
  history() {
    const b = this.requireCurrent();
    return this.store.history(b.project.id);
  }
  rename(id, name) {
    const p = this.store.rename(id, name);
    this.hub.broadcast({ type: "projects" });
    return p;
  }
  remove(id) {
    this.store.remove(id);
    if (this.current?.project.id === id) {
      this.current = null;
      this.store.currentId = null;
      this.hub.broadcast({ type: "build", buildId: "", projectId: "", n: 0 });
    }
    this.hub.broadcast({ type: "projects" });
  }
  // ---------------------------------------------------------------- redstone
  /** What the viewer's simulator needs to run the same simulation as the server. */
  simInfo() {
    const b = this.requireCurrent();
    const catalog = getCatalog(b.result.version);
    return {
      buildId: b.buildId,
      version: b.result.version.id,
      fullCubes: catalogData.fullCubes.filter((n) => catalog.has(n)),
      defaults: {
        piston_head: catalog.defaultProps("piston_head"),
        moving_piston: catalog.defaultProps("moving_piston")
      },
      circuit: b.result.spec.circuit ?? null,
      blockEntities: b.result.volume.blockEntities.map((be) => ({ pos: be.pos, data: be.data }))
    };
  }
  /**
   * Run redstone tests on the current build: the stored ones, or ones given here (with extra
   * inputs/outputs for this run). `locations` reruns everything at other world positions, where
   * dust and pistons update their neighbours in another order, to catch location-dependent
   * circuits. `show` plays one test live in the viewer.
   */
  simulate(opts) {
    const b = this.requireCurrent();
    const stored = b.result.spec.circuit ?? {};
    const errors = [];
    const parseIo = (map, kind) => {
      const out = {};
      for (const [name, io] of Object.entries(map ?? {})) {
        const r = circuitIoSchema.safeParse(io);
        if (r.success) out[name] = r.data;
        else
          errors.push(
            `${kind}.${name}: ${r.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join("; ")}`
          );
      }
      return out;
    };
    const circuit = {
      ...stored,
      inputs: { ...stored.inputs, ...parseIo(opts.inputs, "inputs") },
      outputs: { ...stored.outputs, ...parseIo(opts.outputs, "outputs") }
    };
    let tests = [];
    if (opts.tests) {
      opts.tests.forEach((t, k) => {
        const r = circuitTestSchema.safeParse(t);
        if (r.success) tests.push(r.data);
        else
          errors.push(
            `tests[${k}]: ${r.error.issues.map((i) => `${i.path.join(".") || "test"}: ${i.message}`).join("; ")}`
          );
      });
    } else {
      tests = stored.tests ?? [];
      if (opts.only?.length) {
        const missing = opts.only.filter((n2) => !tests.some((t) => t.name === n2));
        if (missing.length)
          errors.push(`No stored test named ${missing.map((n2) => `"${n2}"`).join(", ")}.`);
        tests = tests.filter((t) => opts.only?.includes(t.name));
      }
    }
    if (errors.length) return { text: `Not run:
- ${errors.join("\n- ")}`, ok: false };
    const catalog = getCatalog(b.result.version);
    const volume = b.result.volume;
    const run = (offset) => runCircuit(
      worldFor(volume, catalog, offset ? { offset } : {}),
      circuit,
      volume.origin,
      {
        tests
      }
    ).report;
    const report = run();
    const lines = [formatReport(report)];
    if (tests.length === 0)
      lines.push(
        'No tests: give `tests` here, or store them in the spec under circuit.tests (edit_build {op:"circuit"}).'
      );
    const values = this.circuitValues(circuit);
    if (values) lines.push(`At rest: ${values}`);
    let ok = report.errors.length === 0 && report.tests.every((t) => t.ok);
    const n = Math.min(16, Math.max(1, opts.locations ?? 1));
    if (n > 1) {
      const differing = /* @__PURE__ */ new Set();
      for (let k = 1; k < n; k++) {
        const other = run([k * 7, 64 + k, k * 3]);
        other.tests.forEach((t, j) => {
          const base = report.tests[j];
          if (base && base.ok !== t.ok) differing.add(t.name);
        });
      }
      lines.push(
        differing.size ? `\u26A0 Location-dependent: ${[...differing].join(", ")} pass at some world positions and fail at others (update order). Make the design independent of it.` : `Same results at ${n} world positions.`
      );
      if (differing.size) ok = false;
    }
    if (opts.show) {
      const test = tests.find((t) => t.name === opts.show);
      if (!test) lines.push(`show: no test named "${opts.show}".`);
      else {
        this.hub.broadcast({
          type: "sim",
          buildId: b.buildId,
          test,
          circuit
        });
        lines.push(
          this.hub.count > 0 ? `Playing "${test.name}" in the viewer.` : "No viewer is open to play it in."
        );
      }
    }
    return { text: lines.join("\n"), ok };
  }
  /** "A=0, B=0, S=0" for the circuit's named I/O at rest, or null without any. */
  circuitValues(circuit) {
    const b = this.requireCurrent();
    const names = [...Object.keys(circuit.inputs ?? {}), ...Object.keys(circuit.outputs ?? {})];
    if (!names.length) return null;
    const { circuit: c } = runCircuit(
      worldFor(b.result.volume, getCatalog(b.result.version)),
      { inputs: circuit.inputs, outputs: circuit.outputs },
      b.result.volume.origin,
      { tests: [] }
    );
    if (c.errors.length) return null;
    return Object.entries(c.values()).map(([k, v]) => `${k}=${v}`).join(", ");
  }
  /** Compact text summary used in tool results. */
  summary(build) {
    const v = build.result.volume;
    const changed = build.result.site?.changed;
    const counts = changed ? [...changedCounts(v, changed).entries()] : [...v.counts().entries()];
    const byName = /* @__PURE__ */ new Map();
    for (const [s, n] of counts) byName.set(blockNameOf(s), (byName.get(blockNameOf(s)) ?? 0) + n);
    const top = [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, n]) => `${name} \xD7${n.toLocaleString("en-US")}`).join(", ");
    const lines = [
      `Build "${build.record.spec.name}" v${build.record.n} (project ${build.project.id}) \xB7 Minecraft ${build.result.version.id} \xB7 ${v.sizeX}\xD7${v.sizeY}\xD7${v.sizeZ} (origin ${v.origin.join(",")}) \xB7 ${build.result.blockCount.toLocaleString("en-US")} blocks \xB7 ${byName.size} block types \xB7 compiled in ${build.result.compileMs} ms`,
      `${changed ? "Blocks the build places" : "Top materials"}: ${top || "\u2014"}`
    ];
    if (build.result.warnings.length)
      lines.push(`Warnings:
- ${build.result.warnings.join("\n- ")}`);
    if (build.result.circuit) lines.push(`Redstone \u2014 ${formatReport(build.result.circuit)}`);
    const siteId = build.record.spec.site?.id;
    const site = siteId ? this.sites.get(siteId) : null;
    if (site && build.result.site) {
      const where = site.source.kind === "world" ? `world "${site.source.worldName}" (${site.source.dimension})` : `schematic ${site.source.filename}`;
      lines.push(
        `Site ${site.info.id}: ${where}, spec (0,0,0) = world (${site.origin.join(", ")}). ${build.result.site.changes.toLocaleString("en-US")} blocks differ from the site. The terrain tool maps the ground.`
      );
    }
    const open = this.feedback().filter((f) => f.status === "open").length;
    if (open)
      lines.push(`${open} open feedback note(s) from the user in the viewer: call get_feedback.`);
    lines.push(`Viewer: ${this.config.baseUrl}/ (${this.hub.count} open)`);
    return lines.join("\n");
  }
};
function worldInfo(w) {
  return {
    id: w.id,
    name: w.name,
    folder: w.folder,
    launcher: w.launcher,
    version: w.version,
    lastPlayed: w.lastPlayed,
    gameMode: w.gameMode,
    player: w.player,
    spawn: w.spawn,
    dimensions: w.dimensions,
    hasIcon: w.hasIcon,
    supported: w.dimensions.length > 0
  };
}
function datapackChanges(result) {
  const v = result.volume;
  const nbt = new Map(v.blockEntities.map((be) => [v.index(...be.pos), be.data]));
  const out = [];
  let i = 0;
  for (let y = 0; y < v.sizeY; y++)
    for (let z3 = 0; z3 < v.sizeZ; z3++)
      for (let x = 0; x < v.sizeX; x++, i++) {
        const id = v.data[i];
        if (id === 0) continue;
        const data = nbt.get(i);
        out.push({
          pos: [x - result.anchor[0], y - result.anchor[1], z3 - result.anchor[2]],
          state: v.palette[id],
          ...data ? { nbt: data } : {},
          before: "minecraft:air"
        });
      }
  return out;
}
function cropMask(result, bounds) {
  const v = result.volume;
  const changed = result.site?.changed;
  const [x0, y0, z0] = bounds.lo;
  const [x1, y1, z1] = bounds.hi;
  const sx = x1 - x0 + 1;
  const out = new Uint8Array(sx * (y1 - y0 + 1) * (z1 - z0 + 1));
  let i = 0;
  for (let y = y0; y <= y1; y++)
    for (let z3 = z0; z3 <= z1; z3++) {
      const from = v.index(x0, y, z3);
      out.set(changed.subarray(from, from + sx), i);
      i += sx;
    }
  return out;
}
function changedCounts(v, changed) {
  const byId = new Uint32Array(v.palette.length);
  for (let i = 0; i < v.data.length; i++) if (changed[i]) byId[v.data[i]]++;
  const out = /* @__PURE__ */ new Map();
  for (let id = 1; id < byId.length; id++)
    if (byId[id]) out.set(v.palette[id], byId[id]);
  return out;
}

// apps/server/src/core/CaptureBroker.ts
var CaptureBroker = class {
  constructor(hub) {
    this.hub = hub;
  }
  hub;
  pending = /* @__PURE__ */ new Map();
  seq = 0;
  async request(req, timeoutMs = 25e3) {
    const client = this.hub.best();
    if (!client) throw new Error("No viewer is open.");
    const requestId = `cap${++this.seq}`;
    return new Promise((resolve3, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("The viewer did not answer in time."));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve3, reject, timer });
      this.hub.send(client, { type: "capture", request: { ...req, requestId } });
    });
  }
  fulfill(requestId, images, error) {
    const p = this.pending.get(requestId);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(requestId);
    if (images) p.resolve(images);
    else p.reject(new Error(error ?? "Capture failed."));
    return true;
  }
};

// apps/server/src/core/EventHub.ts
var EventHub = class {
  clients = /* @__PURE__ */ new Map();
  seq = 0;
  waiters = [];
  add(res) {
    const id = `v${++this.seq}`;
    const client = {
      id,
      res,
      connectedAt: Date.now(),
      lastActive: Date.now(),
      visible: true,
      camera: null
    };
    this.clients.set(id, client);
    res.on("close", () => this.clients.delete(id));
    for (const w of this.waiters.splice(0)) w();
    return client;
  }
  send(client, event) {
    client.res.write(`data: ${JSON.stringify(event)}

`);
  }
  broadcast(event) {
    for (const c of this.clients.values()) this.send(c, event);
  }
  update(id, patch) {
    const c = this.clients.get(id);
    if (!c) return;
    Object.assign(c, patch);
    c.lastActive = Date.now();
  }
  get count() {
    return this.clients.size;
  }
  /** The tab the user is most likely looking at. */
  best() {
    let best = null;
    for (const c of this.clients.values()) {
      if (!best) best = c;
      else if (c.visible !== best.visible) best = c.visible ? c : best;
      else if (c.lastActive > best.lastActive) best = c;
    }
    return best;
  }
  /** Resolve when a viewer connects (or after timeoutMs). */
  waitForClient(timeoutMs) {
    if (this.clients.size > 0) return Promise.resolve(true);
    return new Promise((resolve3) => {
      const timer = setTimeout(() => resolve3(this.clients.size > 0), timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        resolve3(true);
      });
    });
  }
  heartbeat() {
    for (const c of this.clients.values()) c.res.write(": ping\n\n");
  }
};

// apps/server/src/core/ProjectStore.ts
import {
  existsSync as existsSync9,
  mkdirSync as mkdirSync4,
  readdirSync as readdirSync3,
  readFileSync as readFileSync8,
  renameSync as renameSync4,
  writeFileSync as writeFileSync6
} from "node:fs";
import { join as join9 } from "node:path";
function slug2(name) {
  const s = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return s || "build";
}
function writeJson(path2, value) {
  writeFileSync6(`${path2}.tmp`, JSON.stringify(value, null, 1));
  renameSync4(`${path2}.tmp`, path2);
}
var ProjectStore = class {
  root = appDir("projects");
  dir(id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid project id "${id}".`);
    return join9(this.root, id);
  }
  read(id) {
    const file = join9(this.dir(id), "project.json");
    if (!existsSync9(file)) throw new Error(`Project not found: ${id}`);
    return JSON.parse(readFileSync8(file, "utf8"));
  }
  write(p) {
    writeJson(join9(this.dir(p.id), "project.json"), p);
  }
  list() {
    if (!existsSync9(this.root)) return [];
    const out = [];
    for (const id of readdirSync3(this.root)) {
      try {
        const { history: _history, ...info } = this.read(id);
        out.push(info);
      } catch {
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  get(id) {
    const { history: _history, ...info } = this.read(id);
    return info;
  }
  exists(id) {
    return existsSync9(join9(this.dir(id), "project.json"));
  }
  create(name, minecraftVersion) {
    const base = slug2(name);
    let id = base;
    for (let i = 2; existsSync9(this.dir(id)); i++) id = `${base}-${i}`;
    mkdirSync4(join9(this.dir(id), "versions"), { recursive: true });
    const now = Date.now();
    const p = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      minecraftVersion,
      versions: 0,
      blockCount: 0,
      history: []
    };
    this.write(p);
    return this.get(id);
  }
  history(id) {
    return this.read(id).history;
  }
  getVersion(id, n) {
    const file = join9(this.dir(id), "versions", `${String(n).padStart(4, "0")}.json`);
    if (!existsSync9(file)) throw new Error(`Version ${n} of ${id} not found.`);
    return JSON.parse(readFileSync8(file, "utf8"));
  }
  latestVersion(id) {
    const p = this.read(id);
    const last = p.history[p.history.length - 1];
    return last ? this.getVersion(id, last.n) : null;
  }
  addVersion(id, record) {
    const p = this.read(id);
    const n = (p.history[p.history.length - 1]?.n ?? 0) + 1;
    const full = { ...record, n };
    writeJson(join9(this.dir(id), "versions", `${String(n).padStart(4, "0")}.json`), full);
    const { spec: _spec, ...summary } = full;
    p.history.push(summary);
    p.versions = p.history.length;
    p.updatedAt = full.createdAt;
    p.name = record.spec.name;
    p.minecraftVersion = record.spec.minecraftVersion;
    p.blockCount = record.blockCount;
    this.write(p);
    return full;
  }
  rename(id, name) {
    const p = this.read(id);
    p.name = name;
    this.write(p);
    return this.get(id);
  }
  /** Moves the project to <home>/trash (recoverable by hand). */
  remove(id) {
    const trash = appDir("trash");
    renameSync4(this.dir(id), join9(trash, `${id}-${Date.now()}`));
  }
  feedback(id) {
    const file = join9(this.dir(id), "feedback.json");
    if (!existsSync9(file)) return [];
    return JSON.parse(readFileSync8(file, "utf8"));
  }
  saveFeedback(id, items) {
    writeJson(join9(this.dir(id), "feedback.json"), items);
  }
  get currentId() {
    const file = join9(appHome(), "state.json");
    if (!existsSync9(file)) return null;
    try {
      const id = JSON.parse(readFileSync8(file, "utf8")).current ?? null;
      return id && this.exists(id) ? id : null;
    } catch {
      return null;
    }
  }
  set currentId(id) {
    writeJson(join9(appHome(), "state.json"), { current: id });
  }
};

// apps/server/src/http/server.ts
import { existsSync as existsSync10 } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
var FORMATS = /* @__PURE__ */ new Set([
  "schem",
  "schem3",
  "schematic",
  "litematic",
  "nbt",
  "datapack",
  "materials"
]);
function vec(q, ...keys) {
  const v = keys.map((k) => Number.parseInt(q[k] ?? "", 10));
  if (v.some((n) => Number.isNaN(n))) throw new UserError(`Query needs ${keys.join(", ")}.`);
  return v;
}
async function createHttpServer({
  builds,
  assets,
  hub,
  capture,
  config
}) {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 * 1024 });
  app.setErrorHandler((error, _req, reply) => {
    const status = error instanceof UserError ? error.status : error.statusCode ?? 500;
    reply.status(status).send({ error: error instanceof Error ? error.message : String(error) });
  });
  app.addHook("onRequest", async (req, reply) => {
    const hosts = [`127.0.0.1:${config.port}`, `localhost:${config.port}`];
    const { host, origin } = req.headers;
    const site = req.headers["sec-fetch-site"];
    const foreign = !hosts.includes(host ?? "") || origin !== void 0 && !hosts.some((h) => origin === `http://${h}`) || site === "cross-site" || site === "same-site";
    if (foreign) {
      return reply.code(403).send({ error: "VibeSchem only answers its own viewer on this computer." });
    }
  });
  app.get("/api/health", async () => ({
    ok: true,
    name: "vibeschem",
    version: APP_VERSION
  }));
  app.get("/api/events", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no"
    });
    res.write("retry: 1000\n\n");
    const client = hub.add(res);
    hub.send(client, {
      type: "hello",
      clientId: client.id,
      buildId: builds.current?.buildId ?? null
    });
    req.raw.on("close", () => res.end());
  });
  app.post("/api/client/:id/state", async (req) => {
    const { id } = req.params;
    const body = req.body ?? {};
    hub.update(id, {
      ...body.visible !== void 0 ? { visible: body.visible } : {},
      ...body.camera ? { camera: body.camera } : {}
    });
    return { ok: true };
  });
  app.get("/api/build", async () => ({ build: builds.header() }));
  app.post("/api/build", async (req, reply) => {
    const { spec, newProject, label: label2 } = req.body ?? {};
    const out = await builds.create(spec ?? req.body, {
      newProject: newProject ?? true,
      ...label2 ? { label: label2 } : {}
    });
    if (!out.ok) return reply.status(422).send({ ok: false, errors: out.errors });
    return { ok: true, summary: builds.summary(out.build), build: builds.header() };
  });
  app.post("/api/build/edit", async (req, reply) => {
    const { edits, patch, label: label2 } = req.body ?? {};
    const out = await builds.edit({
      ...edits ? { edits } : {},
      ...patch ? { patch } : {},
      ...label2 ? { label: label2 } : {}
    });
    if (!out.ok) return reply.status(422).send({ ok: false, errors: out.errors });
    return { ok: true, summary: builds.summary(out.build), build: builds.header() };
  });
  app.get("/api/render.png", async (req, reply) => {
    const q = req.query;
    const parse = (v) => v.split(",").map(Number);
    const r = await builds.render({
      views: q.views?.split(",") ?? ["iso"],
      size: Number(q.size ?? 640),
      ...q.cutY ? { cutY: Number(q.cutY) } : {},
      ...q.from && q.to ? { focus: { from: parse(q.from), to: parse(q.to) } } : {}
    });
    return reply.header("content-type", "image/png").send(r.images[0]?.png);
  });
  app.get("/api/build/volume", async (req, reply) => {
    const { buildId } = req.query;
    const cur = builds.requireCurrent();
    if (buildId && buildId !== cur.buildId)
      throw new UserError("That build is no longer current.", 409);
    return reply.header("content-type", "application/octet-stream").header("content-encoding", "gzip").header("cache-control", "no-store").send(builds.volumeGz());
  });
  app.get(
    "/api/build/inspect",
    async (req) => builds.inspectAt(vec(req.query, "x", "y", "z"))
  );
  app.get("/api/build/changes", async (req, reply) => {
    const { buildId } = req.query;
    const cur = builds.requireCurrent();
    if (buildId && buildId !== cur.buildId)
      throw new UserError("That build is no longer current.", 409);
    return reply.header("content-type", "application/octet-stream").header("content-encoding", "gzip").header("cache-control", "no-store").send(builds.changesGz());
  });
  app.get("/api/build/terrain", async (req, reply) => {
    const { step } = req.query;
    return reply.header("content-type", "text/plain; charset=utf-8").send(builds.terrain(step ? { step: Number(step) } : {}));
  });
  app.get("/api/build/spec", async () => builds.requireCurrent().record.spec);
  app.get("/api/build/sim", async () => builds.simInfo());
  app.post("/api/build/version", async (req, reply) => {
    const { version, apply } = req.body ?? {};
    if (!version) throw new UserError('Missing "version".');
    const out = await builds.changeVersion(version, Boolean(apply));
    if (!out.ok) return reply.status(422).send({ ok: false, errors: out.errors });
    return { ok: true, build: builds.header() };
  });
  app.get(
    "/api/versions",
    async () => listVersions().map((v) => ({
      id: v.id,
      major: v.major,
      legacy: v.legacy,
      dataVersion: v.dataVersion
    }))
  );
  app.get("/api/history", async () => builds.current ? builds.history() : []);
  app.post("/api/history/restore", async (req, reply) => {
    const { n } = req.body ?? {};
    const out = await builds.restore(Number(n));
    if (!out.ok) return reply.status(422).send({ ok: false, errors: out.errors });
    return { ok: true };
  });
  app.get("/api/projects", async () => ({
    current: builds.current?.project.id ?? null,
    projects: builds.projects()
  }));
  app.post("/api/projects/:id/open", async (req) => {
    const { id } = req.params;
    await builds.open(id);
    return { ok: true };
  });
  app.post("/api/projects/:id/rename", async (req) => {
    const { id } = req.params;
    const { name } = req.body ?? {};
    if (!name?.trim()) throw new UserError('Missing "name".');
    return builds.rename(id, name.trim());
  });
  app.delete("/api/projects/:id", async (req) => {
    const { id } = req.params;
    builds.remove(id);
    return { ok: true };
  });
  app.get("/api/worlds", async () => builds.worlds());
  app.get("/api/worlds/:id/icon.png", async (req, reply) => {
    const { id } = req.params;
    const icon = builds.worldIcon(id);
    if (!icon) return reply.status(404).send({ error: "No icon." });
    return reply.header("content-type", "image/png").header("cache-control", "max-age=3600").send(icon);
  });
  app.get("/api/sites", async () => builds.siteList());
  app.post("/api/sites/import", async (req, reply) => {
    const body = req.body ?? {};
    if (!body.world) throw new UserError('Missing "world".');
    const center = Array.isArray(body.center) ? body.center.filter((n) => Number.isFinite(n)).map((n) => Math.floor(n)) : void 0;
    const { site, outcome } = await builds.importWorldSite({
      world: body.world,
      ...center && center.length >= 2 ? { center } : {},
      ...body.radius ? { radius: Number(body.radius) } : {},
      ...body.dimension ? { dimension: body.dimension } : {},
      ...body.name ? { name: body.name } : {}
    });
    if (!outcome.ok) return reply.status(422).send({ ok: false, errors: outcome.errors });
    return { ok: true, site: site.info, warnings: site.warnings, build: builds.header() };
  });
  app.post("/api/sites/import-file", async (req, reply) => {
    const body = req.body ?? {};
    if (!body.filename || !body.data) throw new UserError('Missing "filename" or "data".');
    const buffer = Buffer.from(body.data.replace(/^data:[^,]*,/, ""), "base64");
    const { site, outcome } = await builds.importSchematicSite(
      buffer,
      body.filename.replace(/^.*[\\/]/, ""),
      body.name
    );
    if (!outcome.ok) return reply.status(422).send({ ok: false, errors: outcome.errors });
    return { ok: true, site: site.info, warnings: site.warnings, build: builds.header() };
  });
  app.get("/api/feedback", async () => builds.feedback());
  app.post("/api/feedback", async (req) => {
    const body = req.body ?? {};
    if (!body.text?.trim()) throw new UserError("Write what you would like to change.");
    return builds.addFeedback({ ...body, text: body.text.trim() });
  });
  app.post("/api/feedback/:id/resolve", async (req) => {
    const { id } = req.params;
    return builds.resolveFeedback([id]);
  });
  app.delete("/api/feedback/:id", async (req) => {
    const { id } = req.params;
    builds.deleteFeedback(id);
    return { ok: true };
  });
  app.get("/api/export", async () => ({
    formats: builds.formats(),
    targets: builds.exportTargets()
  }));
  app.get("/api/export/:format", async (req, reply) => {
    const { format } = req.params;
    if (!FORMATS.has(format)) throw new UserError(`Unknown format "${format}".`);
    const out = builds.export(format);
    return reply.header("content-type", out.mime).header("content-disposition", `attachment; filename="${out.filename}"`).header("x-export-warnings", encodeURIComponent(out.warnings.join(" | "))).send(out.buffer);
  });
  app.post("/api/export/:format/save", async (req) => {
    const { format } = req.params;
    const { target } = req.body ?? {};
    if (!FORMATS.has(format)) throw new UserError(`Unknown format "${format}".`);
    return builds.saveExport(format, target ?? "downloads");
  });
  app.post("/api/export/world", async (req) => {
    const { name } = req.body ?? {};
    return builds.exportWorldCopy(name?.trim() || void 0);
  });
  app.post("/api/export/datapack/install", async (req) => {
    const { world } = req.body ?? {};
    return builds.installDatapack(world || void 0);
  });
  app.get("/api/assets/:version/status", async (req) => {
    const { version } = req.params;
    return assets.getStatus(version);
  });
  app.get("/api/assets/:version/manifest", async (req) => {
    const { version } = req.params;
    const pack = await assets.ensure(version);
    return pack.data.manifest;
  });
  app.get("/api/assets/:version/atlas.png", async (req, reply) => {
    const { version } = req.params;
    const pack = await assets.ensure(version);
    return reply.header("content-type", "image/png").header("cache-control", "public, max-age=86400").send(pack.atlas);
  });
  app.post("/api/assets/:version/models", async (req) => {
    const { version } = req.params;
    const { states } = req.body ?? {};
    if (!Array.isArray(states)) throw new UserError('Missing "states".');
    return assets.bake(version, states.slice(0, 2e4));
  });
  app.post("/api/capture/:requestId", async (req) => {
    const { requestId } = req.params;
    const body = req.body ?? {};
    const images = body.images?.map((i) => ({
      view: i.view,
      png: Buffer.from(i.png.replace(/^data:image\/png;base64,/, ""), "base64")
    }));
    return { ok: capture.fulfill(requestId, images ?? null, body.error) };
  });
  if (existsSync10(config.webDist)) {
    await app.register(fastifyStatic, { root: config.webDist, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api")) return reply.sendFile("index.html");
      return reply.status(404).send({ error: `Not found: ${req.method} ${req.url}` });
    });
  }
  setInterval(() => hub.heartbeat(), 2e4).unref();
  return app;
}

// apps/server/src/mcp/server.ts
import { existsSync as existsSync11, readdirSync as readdirSync4, readFileSync as readFileSync9 } from "node:fs";
import { join as join10 } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z as z2 } from "zod";
var INSTRUCTIONS = `VibeSchem builds Minecraft structures from a BuildSpec (JSON) and shows them in a live 3D viewer in the user's browser, textured with the real game's blocks. The user looks at the viewer; you look at renders returned by the tools.

New build:
1. Once per session, before your first build, call read_guide("workflow") \u2014 it is short and sets the bar for quality. Read read_guide("spec") for the BuildSpec language, and the topic guides you need (roofs, styles, palettes, details, landscape, scripts).
2. Plan like an expert builder (massing, palette, proportions, depth), then call create_build with the complete spec. Prefer components + repeat/symmetry, palette mixes and scripts over long lists of single blocks.
3. create_build returns a rendered preview: critique it like a builder (silhouette, depth, texture, roof, grounding, scale) and fix weak spots with edit_build before you present it. render_views gives more angles, close-ups and sections.
4. Then tell the user in a few sentences what you built and that it's in the viewer, where they can export it.

Changes: when the user asks to change something, call get_feedback first \u2014 they can pin notes on blocks in the viewer, and each note says which operation placed that block. Edit with edit_build by operation id, then resolve_feedback with a one-line reply.

Redstone: VibeSchem simulates Minecraft Java redstone faithfully for the build's version (game ticks, update order, quasi-connectivity, pistons, torch burnout, falling sand and gravel, flowing water and lava, hoppers moving items). For any circuit, read read_guide("redstone"), declare named inputs/outputs and tests in the spec's "circuit" section \u2014 they run on every build like unit tests, and the summary reports them \u2014 and use simulate to try scenarios, measure delays and catch location-dependent designs. Never hand over a circuit whose tests fail.

Building on the player's world: the player can give you a world (or a schematic) and a point to build at. worlds lists their saved worlds; import_site reads an area (centre + radius, default where they stand) into a new project and returns a terrain report: ground heights, water, trees, flat spots, existing builds. Read read_guide("terrain"), then build on it with edit_build (the spec already has "site"): flatten plots with blending, foundations down to the ground, paths that follow it, ground:true to stand trees and components on it, ground()/surface() in scripts. Coordinates are relative to the chosen point. Exports go back to the same world coordinates: a copy of the world with the build in it (export_build format "world"), a vanilla data pack with /fill commands and undo (no mods), or schematics for //paste -o.

Rules: minecraftVersion is strict \u2014 only blocks that exist in that version are accepted; errors suggest alternatives and list_blocks checks availability. Coordinates: +X east, +Y up, +Z south (north = -Z); y=0 is ground level. Give every operation a short "id".`;
var GUIDE_TOPICS = [
  "workflow",
  "spec",
  "principles",
  "roofs",
  "styles",
  "palettes",
  "details",
  "landscape",
  "terrain",
  "scripts",
  "versions",
  "redstone",
  "examples"
];
var vec32 = z2.array(z2.number().int()).length(3).describe("[x, y, z]");
var VIEW_NAMES = [
  "iso",
  "iso_nw",
  "iso_ne",
  "iso_sw",
  "front",
  "back",
  "left",
  "right",
  "top",
  "user"
];
function text(t) {
  return { type: "text", text: t };
}
function errorResult(message) {
  return { content: [text(message)], isError: true };
}
async function guarded(fn) {
  try {
    return await fn();
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : String(error));
  }
}
function buildMcpServer({ builds, config }) {
  const server = new McpServer(
    { name: "vibeschem", version: APP_VERSION },
    { instructions: INSTRUCTIONS }
  );
  const outcome = async (out, preview) => {
    if (!out.ok) {
      return errorResult(
        `The spec was not applied \u2014 fix these and call again:
- ${out.errors.join("\n- ")}`
      );
    }
    const content = [text(builds.summary(out.build))];
    if (preview) {
      const r = await builds.render({ views: ["iso"], size: 760 });
      for (const img of r.images)
        content.push({ type: "image", data: img.png.toString("base64"), mimeType: "image/png" });
      if (r.note) content.push(text(r.note));
    } else {
      void builds.showViewer();
    }
    return { content };
  };
  server.registerTool(
    "read_guide",
    {
      title: "Read building guide",
      description: `Expert building guides and the full BuildSpec reference. Topics: ${GUIDE_TOPICS.join(", ")}. Start with "workflow"; read "spec" before writing your first BuildSpec.`,
      inputSchema: { topic: z2.enum(GUIDE_TOPICS) },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ topic }) => guarded(async () => {
      const file = join10(config.guidesDir, `${topic}.md`);
      if (!existsSync11(file)) {
        const have = existsSync11(config.guidesDir) ? readdirSync4(config.guidesDir).join(", ") : "none";
        return errorResult(`Guide "${topic}" not found (available: ${have}).`);
      }
      return { content: [text(readFileSync9(file, "utf8"))] };
    })
  );
  server.registerTool(
    "create_build",
    {
      title: "Create build",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      description: 'Build a Minecraft structure in VibeSchem: compile a BuildSpec and show it in the live 3D viewer (opens the browser if needed). Returns a summary and a rendered preview image. Starts a new project (with its own version history) unless newProject is false, which replaces the current build as a new version. Errors (unknown blocks for the version, bad fields) come back as a list to fix. BuildSpec: {name, minecraftVersion, palette?, components?, operations:[{type, id, \u2026}], circuit?}; operation types: box, line, cylinder, cone, sphere, dome, polygon, roof, arch, blocks, layers, terrain, tree, scatter, replace, flatten, foundation, path, group, place, script \u2014 see read_guide("spec"). site = build on an area imported with import_site (see read_guide("terrain")). circuit = named redstone inputs/outputs + tests, run by the simulator on every build \u2014 see read_guide("redstone").',
      inputSchema: {
        spec: z2.record(z2.string(), z2.unknown()).describe("The BuildSpec object."),
        newProject: z2.boolean().optional().describe("Default true. false = new version of the current project."),
        label: z2.string().optional().describe("Short name for this version in the history."),
        preview: z2.boolean().optional().describe("Return a rendered image (default true).")
      }
    },
    async ({ spec, newProject, label: label2, preview }) => guarded(
      async () => outcome(
        await builds.create(spec, {
          newProject: newProject ?? true,
          ...label2 ? { label: label2 } : {}
        }),
        preview ?? true
      )
    )
  );
  server.registerTool(
    "edit_build",
    {
      title: "Edit build",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      description: 'Change the current VibeSchem Minecraft build without resending it; saved as a new version. "edits" (preferred) target operations by id: {op:"add", operations, after?|before?|into?: id} \xB7 {op:"replace", id, with} \xB7 {op:"update", id, set:{field: value|null}} \xB7 {op:"remove", ids} \xB7 {op:"palette", set:{key: entry|null}} \xB7 {op:"component", name, set} \xB7 {op:"meta", set:{name?, minecraftVersion?, anchor?, \u2026}} \xB7 {op:"circuit", set:{inputs?, outputs?: {name: io|null}, tests?: [test | {name, remove:true}], settleTicks?}} (redstone I/O and tests, merged by name). "patch" accepts RFC 6902 JSON Patch on the spec for anything else.',
      inputSchema: {
        edits: z2.array(z2.object({ op: z2.string() }).passthrough()).optional(),
        patch: z2.array(z2.object({ op: z2.string(), path: z2.string() }).passthrough()).optional(),
        label: z2.string().optional(),
        preview: z2.boolean().optional().describe("Return a rendered image (default true).")
      }
    },
    async ({ edits, patch, label: label2, preview }) => guarded(
      async () => outcome(
        await builds.edit({
          ...edits ? { edits } : {},
          ...patch ? { patch } : {},
          ...label2 ? { label: label2 } : {}
        }),
        preview ?? true
      )
    )
  );
  server.registerTool(
    "get_build",
    {
      title: "Get current build",
      description: "Summary of the current build (size, materials, warnings, open feedback) and, with spec: true, the full BuildSpec \u2014 use it to continue work started in another session.",
      inputSchema: { spec: z2.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ spec }) => guarded(async () => {
      const cur = builds.requireCurrent();
      const content = [text(builds.summary(cur))];
      if (spec) content.push(text(JSON.stringify(cur.record.spec)));
      return { content };
    })
  );
  server.registerTool(
    "render_views",
    {
      title: "Render views",
      description: "Render the current build with real textures, in one image. views: iso (front-right, default), iso_nw, iso_ne, iso_sw, front (south), back, left (west), right (east), top, user (what the user is looking at right now). focus: frame a region {from, to} for a close-up. cutY: hide everything above this y to see inside (section).",
      inputSchema: {
        views: z2.array(z2.enum(VIEW_NAMES)).max(4).optional(),
        focus: z2.object({ from: vec32, to: vec32 }).optional(),
        cutY: z2.number().int().optional(),
        size: z2.number().int().min(256).max(1400).optional().describe("Pixel size of each view (default 640).")
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ views, focus, cutY, size }) => guarded(async () => {
      const r = await builds.render({
        views: views ?? ["iso", "iso_nw"],
        ...focus ? { focus: { from: focus.from, to: focus.to } } : {},
        ...cutY !== void 0 ? { cutY } : {},
        size: size ?? 640
      });
      const content = r.images.map((img) => ({
        type: "image",
        data: img.png.toString("base64"),
        mimeType: "image/png"
      }));
      if (r.note) content.push(text(r.note));
      return { content };
    })
  );
  server.registerTool(
    "get_feedback",
    {
      title: "Get user feedback",
      description: "The notes the user pinned in the viewer (on a block or a region), with the block there and the id/path of the operation that placed it, plus requests like switching Minecraft version. Call this whenever the user asks for changes. By default also returns an image with the pins drawn.",
      inputSchema: {
        all: z2.boolean().optional().describe("Include resolved notes."),
        image: z2.boolean().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ all, image }) => guarded(async () => {
      const open = builds.feedback().filter((f) => f.status === "open").sort((a, b) => a.createdAt - b.createdAt);
      const items = all ? builds.feedback() : open;
      if (items.length === 0)
        return {
          content: [
            text("No open feedback notes. The user may describe changes in chat instead.")
          ]
        };
      const lines = items.map((f) => {
        const where = f.region ? `region ${f.region.from.join(",")} \u2192 ${f.region.to.join(",")}` : f.pos ? `at ${f.pos.join(",")}` : "whole build";
        const num = open.indexOf(f) + 1;
        const parts2 = [
          `${num ? `#${num} ` : ""}[${f.id}] (${f.status}, v${f.n ?? "?"}) ${where}: "${f.text}"`
        ];
        if (f.block) parts2.push(`   block: ${f.block.replace("minecraft:", "")}`);
        if (f.source) parts2.push(`   placed by: ${f.source}`);
        if (f.targetVersion) parts2.push(`   wants Minecraft ${f.targetVersion}`);
        if (f.reply) parts2.push(`   your reply: ${f.reply}`);
        return parts2.join("\n");
      });
      const content = [text(lines.join("\n"))];
      const pinned = open.filter((f) => f.pos || f.region);
      if ((image ?? true) && pinned.length > 0) {
        const pts = pinned.flatMap(
          (f) => f.region ? [f.region.from, f.region.to] : [f.pos]
        );
        const lo = [0, 1, 2].map((i) => Math.min(...pts.map((p) => p[i])) - 6);
        const hi = [0, 1, 2].map((i) => Math.max(...pts.map((p) => p[i])) + 6);
        const r = await builds.render({
          views: ["user", "iso"],
          size: 640,
          pins: true,
          focus: { from: lo, to: hi }
        });
        for (const img of r.images)
          content.push({
            type: "image",
            data: img.png.toString("base64"),
            mimeType: "image/png"
          });
      }
      return { content };
    })
  );
  server.registerTool(
    "resolve_feedback",
    {
      title: "Resolve feedback",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      description: "Mark notes the user pinned on blocks in the VibeSchem viewer as done after addressing them; the reply is shown to the user next to the note.",
      inputSchema: { ids: z2.array(z2.string()).min(1), reply: z2.string().optional() }
    },
    async ({ ids, reply }) => guarded(async () => {
      const done = builds.resolveFeedback(ids, reply);
      return { content: [text(`Resolved ${done.length} note(s).`)] };
    })
  );
  server.registerTool(
    "inspect",
    {
      title: "Inspect blocks",
      description: 'Read exactly what is in the build. With only "from": the block at that spot and the operation that placed it. With "from" and "to": text slices of the region (one character per block + legend + which operations placed what), along axis y (floor plans, default), z (front elevations) or x (side elevations). Keep regions small (\u2264 ~40\xD740 per slice).',
      inputSchema: { from: vec32, to: vec32.optional(), axis: z2.enum(["y", "z", "x"]).optional() },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ from, to, axis: axis2 }) => guarded(async () => {
      if (!to) {
        const hit = builds.inspectAt(from);
        return {
          content: [
            text(
              `${from.join(",")}: ${hit.state}${hit.source ? `
placed by: ${hit.source}` : ""}`
            )
          ]
        };
      }
      return { content: [text(builds.inspectRegion(from, to, axis2 ?? "y"))] };
    })
  );
  server.registerTool(
    "list_blocks",
    {
      title: "List blocks",
      description: `Check blocks against a Minecraft version (default: the current build's). "query" searches names (e.g. "deepslate stairs"); "names" checks exact blocks and shows their properties, or when they were added if missing. Also lists the supported versions when called with versions: true.`,
      inputSchema: {
        query: z2.string().optional(),
        names: z2.array(z2.string()).max(60).optional(),
        version: z2.string().optional(),
        versions: z2.boolean().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ query, names, version, versions }) => guarded(async () => {
      if (versions) {
        const majors = /* @__PURE__ */ new Map();
        for (const v of listVersions())
          majors.set(v.major, [...majors.get(v.major) ?? [], v.id]);
        return {
          content: [
            text([...majors.entries()].map(([m, ids]) => `${m}: ${ids.join(", ")}`).join("\n"))
          ]
        };
      }
      const vid = version ?? builds.current?.result.version.id ?? LATEST_VERSION.id;
      const info = resolveVersion(vid);
      if (!info) return errorResult(`Unknown version "${vid}".`);
      const cat = getCatalog(info);
      const lines = [`Minecraft ${info.id} (${cat.size} blocks)`];
      if (query) {
        const hits = cat.search(query, 80);
        lines.push(hits.length ? hits.join(", ") : `No block matches "${query}".`);
      }
      for (const raw of names ?? []) {
        const name = raw.replace(/^minecraft:/, "").replace(/\[.*$/, "");
        const real = cat.resolveName(name);
        if (real) {
          const props = cat.props(real) ?? [];
          lines.push(
            `\u2713 ${real}${real !== name ? ` (named ${real} in this version)` : ""}${props.length ? ` [${props.map((p) => `${p.name}=${p.values.join("|")}`).join(", ")}]` : ""}`
          );
        } else {
          const since = blockAddedIn(name);
          lines.push(
            `\u2717 ${name}: ${since ? `added in ${since}` : "unknown"}${cat.suggest(name, 3).length ? ` \u2014 try ${cat.suggest(name, 3).join(", ")}` : ""}`
          );
        }
      }
      return { content: [text(lines.join("\n"))] };
    })
  );
  server.registerTool(
    "worlds",
    {
      title: "List Minecraft worlds",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "The player's Minecraft Java worlds on this computer (official launcher, Prism, MultiMC, CurseForge, Modrinth): id, name, version, where the player stands, dimensions. Use an id with import_site. Worlds are only read.",
      inputSchema: {}
    },
    async () => guarded(async () => {
      const list2 = builds.worlds();
      if (!list2.length)
        return {
          content: [
            text(
              "No Minecraft worlds found in the usual saves folders. Ask the player for the world folder path (import_site accepts it), or for a schematic file."
            )
          ]
        };
      const lines = list2.slice(0, 40).map((w) => {
        const played = w.lastPlayed ? new Date(w.lastPlayed).toISOString().slice(0, 10) : "?";
        const pos = w.player ? `player at ${w.player.pos.join(" ")} (${w.player.dimension.replace("minecraft:", "")})` : "player position unknown";
        return `- ${w.id} "${w.name}" \xB7 ${w.version ?? "unknown version"} \xB7 ${w.gameMode ?? ""} \xB7 last played ${played} \xB7 ${pos} \xB7 ${w.launcher}`;
      });
      return {
        content: [text(`${list2.length} world(s), most recent first:
${lines.join("\n")}`)]
      };
    })
  );
  server.registerTool(
    "import_site",
    {
      title: "Import a site to build on",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      description: "Read an area of the player's Minecraft world (or a schematic file) and start a new project on it, shown in the viewer: then build on the real terrain with edit_build. world: id or name from worlds, or a world folder path. center: [x, z] or [x, y, z] in world coordinates (default: where the player stands); radius: half-size of the square area (default 48, max 128). Or file: a .schem/.schematic/.litematic/.nbt path. The world is only read. Returns the terrain report (as the terrain tool) and a preview.",
      inputSchema: {
        world: z2.string().optional(),
        center: z2.array(z2.number()).min(2).max(3).optional().describe("[x, z] or [x, y, z], world coordinates"),
        radius: z2.number().int().min(4).max(128).optional(),
        dimension: z2.string().optional().describe("minecraft:overworld (default: the player's), minecraft:the_nether, \u2026"),
        file: z2.string().optional().describe("A schematic file to use as the site instead of a world."),
        name: z2.string().optional()
      }
    },
    async ({ world, center, radius, dimension, file, name }) => guarded(async () => {
      if (!world && !file) return errorResult('Give "world" (see worlds) or "file".');
      const { site, outcome: out } = file ? await builds.importSchematicFile(file, name) : await builds.importWorldSite({
        world,
        ...center ? { center } : {},
        ...radius ? { radius } : {},
        ...dimension ? { dimension } : {},
        ...name ? { name } : {},
        allowPath: true
      });
      if (!out.ok) return errorResult(out.errors.join("\n"));
      const content = [
        text(
          `${builds.terrain()}

The project "${out.build.record.spec.name}" (site ${site.info.id}) is open in the viewer. Add operations with edit_build ({op:"add"}); keep "site" and minecraftVersion ${site.version} in the spec.`
        )
      ];
      const r = await builds.render({ views: ["iso"], size: 760 });
      for (const img of r.images)
        content.push({ type: "image", data: img.png.toString("base64"), mimeType: "image/png" });
      return { content };
    })
  );
  server.registerTool(
    "terrain",
    {
      title: "Terrain report",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "The ground of the current site as it is now: height map in spec coordinates (y of the top ground block), water, trees, flattest open spots, existing builds, and how spec coordinates map to the world. from/to zoom into a region; step sets the map spacing.",
      inputSchema: {
        from: vec32.optional(),
        to: vec32.optional(),
        step: z2.number().int().min(1).max(32).optional()
      }
    },
    async ({ from, to, step }) => guarded(async () => ({
      content: [
        text(
          builds.terrain({
            ...step ? { step } : {},
            ...from && to ? { from, to } : {}
          })
        )
      ]
    }))
  );
  server.registerTool(
    "export_build",
    {
      title: "Export build",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      description: "Export the current VibeSchem build for Minecraft. Formats: schem (Sponge v2, WorldEdit 7+/FAWE, 1.13+, default), schem3 (Sponge v3, WorldEdit 7.3+), schematic (MCEdit, WorldEdit 6 for 1.8\u20131.12), litematic (Litematica), nbt (vanilla structure block / /place template), datapack (vanilla commands, no mods: /function \u2026/build builds it where the player stands \u2014 or, on a site, at its world position \u2014 and \u2026/undo removes it), materials (CSV shopping list), world (builds on a site imported from a world only: a new copy of that world with the build in it; the original is never changed). On a site the schematics hold only the changed area and keep its world position (WorldEdit //paste -o). saveTo writes the file straight into the player's Minecraft folder: worldedit (config/worldedit/schematics, single player), litematica (schematics/) or downloads, under a new name if that file already exists (never overwrites); saveTo world (datapack only) installs the pack into a world's datapacks folder. Without saveTo returns a download link. The viewer has an Export button too.",
      inputSchema: {
        format: z2.enum([
          "schem",
          "schem3",
          "schematic",
          "litematic",
          "nbt",
          "datapack",
          "materials",
          "world"
        ]).optional(),
        saveTo: z2.enum(["worldedit", "litematica", "downloads", "world"]).optional(),
        world: z2.string().optional().describe(
          `datapack + saveTo "world": the world id (from worlds) to install it in; default the site's world.`
        ),
        name: z2.string().optional().describe('format "world": name of the new world copy.')
      }
    },
    async ({ format, saveTo, world, name }) => guarded(async () => {
      if (format === "world") {
        const copy = await builds.exportWorldCopy(name);
        return {
          content: [
            text(
              `Created the world "${copy.name}" (folder ${copy.path}) with the build in it: ${copy.blocks.toLocaleString("en-US")} blocks in ${copy.chunks} chunks. The original world is untouched. The player opens "${copy.name}" from Singleplayer; light is recomputed when the area loads.`
            )
          ]
        };
      }
      if (format === "datapack" && saveTo === "world") {
        const inst = builds.installDatapack(world);
        return {
          content: [
            text(
              `Installed the data pack in "${inst.world}" (${inst.path}). In that world (cheats on): /reload, then /function ${inst.functionId}/build \u2014 undo with /function ${inst.functionId}/undo.${inst.warnings.length ? `
Notes: ${inst.warnings.join(" ")}` : ""}`
            )
          ]
        };
      }
      if (saveTo === "world") return errorResult('saveTo "world" is for format "datapack".');
      const formats = builds.formats();
      const fmt = format ?? formats.find((f) => f.recommended)?.id ?? "schem";
      if (saveTo) {
        const saved = builds.saveExport(fmt, saveTo);
        return {
          content: [
            text(
              `Saved ${saved.path}${saved.warnings.length ? `
Warnings: ${saved.warnings.join("; ")}` : ""}`
            )
          ]
        };
      }
      const out = builds.export(fmt);
      const targets = builds.exportTargets().filter((t) => t.exists).map((t) => `${t.id} (${t.path})`);
      return {
        content: [
          text(
            `${out.filename} (${(out.buffer.length / 1024).toFixed(1)} KB): ${config.baseUrl}/api/export/${fmt}` + (out.warnings.length ? `
Warnings: ${out.warnings.join("; ")}` : "") + (targets.length ? `
Can also save directly to: ${targets.join(", ")}` : "")
          )
        ]
      };
    })
  );
  server.registerTool(
    "history",
    {
      title: "Version history",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      description: "List the saved versions of the current VibeSchem Minecraft build, or restore one (restoring adds a new version, nothing is lost).",
      inputSchema: {
        action: z2.enum(["list", "restore"]),
        n: z2.number().int().positive().optional()
      }
    },
    async ({ action, n }) => guarded(async () => {
      if (action === "restore") {
        if (!n) return errorResult("Pass n, the version to restore.");
        return outcome(await builds.restore(n), true);
      }
      const rows = builds.history().map(
        (v) => `v${v.n} ${new Date(v.createdAt).toISOString().slice(0, 16).replace("T", " ")} \xB7 ${v.label} \xB7 ${v.size.join("\xD7")} \xB7 ${v.blockCount} blocks`
      );
      return { content: [text(rows.join("\n") || "No versions yet.")] };
    })
  );
  server.registerTool(
    "projects",
    {
      title: "Projects",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      description: "List the saved VibeSchem Minecraft build projects, open one in the 3D viewer (it becomes the current build), or rename one.",
      inputSchema: {
        action: z2.enum(["list", "open", "rename"]),
        id: z2.string().optional(),
        name: z2.string().optional()
      }
    },
    async ({ action, id, name }) => guarded(async () => {
      if (action === "open") {
        if (!id) return errorResult("Pass the project id.");
        const b = await builds.open(id);
        return { content: [text(builds.summary(b))] };
      }
      if (action === "rename") {
        if (!id || !name) return errorResult("Pass id and name.");
        builds.rename(id, name);
        return { content: [text(`Renamed to "${name}".`)] };
      }
      const cur = builds.current?.project.id;
      const rows = builds.projects().map(
        (p) => `${p.id === cur ? "\u25B6 " : "  "}${p.id} \xB7 "${p.name}" \xB7 ${p.minecraftVersion} \xB7 ${p.versions} versions \xB7 ${p.blockCount} blocks \xB7 ${new Date(p.updatedAt).toISOString().slice(0, 10)}`
      );
      return { content: [text(rows.join("\n") || "No projects yet.")] };
    })
  );
  server.registerTool(
    "focus_view",
    {
      title: "Point the viewer",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      description: "Move the camera of the user's VibeSchem 3D viewer to a region of the Minecraft build and highlight it, optionally with a short message \u2014 to show them what you mean or changed.",
      inputSchema: { from: vec32, to: vec32.optional(), message: z2.string().max(200).optional() }
    },
    async ({ from, to, message }) => guarded(async () => {
      builds.focus(from, to ?? from, message);
      return { content: [text("Done.")] };
    })
  );
  server.registerTool(
    "simulate",
    {
      title: "Test the redstone",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "Run the current VibeSchem build's redstone in a simulator that follows Minecraft Java's own mechanics for the build's version: game ticks (20/s; repeater delay 1 = 2 ticks), neighbour and shape updates in the game's order, scheduled-tick priorities, quasi-connectivity, pistons with slime/honey and 0-tick spitting, observers, comparators reading containers, torch burnout, falling blocks (sand, gravel, concrete powder, anvils), water and lava flow (and what they wash away or turn to cobblestone), hoppers, droppers and dispensers moving items and buckets. Runs the stored tests (spec.circuit.tests) or the `tests` given here, and reports pass/fail per test with failing cases, latencies (\"expect \u2026 within\"), measured clock periods, traces of signal changes, and events such as torches burning out, blocks popping off or falling blocks landing. `inputs`/`outputs` add or override named I/O for this run only. `locations` (2\u201316) re-runs at other world positions, where dust and pistons update in another order, to catch location-dependent designs. `show` plays one test live in the user's viewer. Test format and step reference: read_guide(\"redstone\").",
      inputSchema: {
        tests: z2.array(z2.record(z2.string(), z2.unknown())).optional().describe(
          "Tests to run instead of the stored ones: {name, steps:[{set:{A:1}}, {wait:4}, {expect:{L:1}, within:10}, \u2026], forAll?:{A:[0,15]}, samples?, trace?:[names]}."
        ),
        only: z2.array(z2.string()).optional().describe("Run only these stored tests (by name)."),
        inputs: z2.record(z2.string(), z2.record(z2.string(), z2.unknown())).optional().describe(
          'Extra named inputs for this run: {"A": {"at": [x,y,z]}} (lever, button, plate, target, trapped chest\u2026; "as" to place a block).'
        ),
        outputs: z2.record(z2.string(), z2.record(z2.string(), z2.unknown())).optional().describe(
          'Extra named outputs: {"Q": {"at": [x,y,z]}} or a bus {"at": [[x,y,z], \u2026]}; "read": "power" for 0\u201315.'
        ),
        locations: z2.number().int().min(1).max(16).optional(),
        show: z2.string().optional().describe("Name of a test to play live in the viewer.")
      }
    },
    async ({ tests, only, inputs, outputs, locations, show }) => guarded(async () => {
      const r = builds.simulate({
        ...tests ? { tests } : {},
        ...only ? { only } : {},
        ...inputs ? { inputs } : {},
        ...outputs ? { outputs } : {},
        ...locations ? { locations } : {},
        ...show ? { show } : {}
      });
      return { content: [text(r.text)] };
    })
  );
  return server;
}
async function startMcpServer(deps) {
  const server = buildMcpServer(deps);
  await server.connect(new StdioServerTransport());
  return server;
}

// apps/server/src/index.ts
function isPortFree(host, port) {
  return new Promise((resolve3) => {
    const probe = createServer();
    probe.once("error", () => resolve3(false));
    probe.once("listening", () => probe.close(() => resolve3(true)));
    probe.listen(port, host);
  });
}
async function findOpenPort(host, start, attempts = 20) {
  for (let port = start; port < start + attempts; port++) {
    if (await isPortFree(host, port)) return port;
  }
  return start;
}
async function listen(app, config) {
  for (let attempt = 0; ; attempt++) {
    config.port = await findOpenPort(config.host, config.port);
    config.baseUrl = `http://${config.host}:${config.port}`;
    try {
      await app.listen({ host: config.host, port: config.port });
      return;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || attempt >= 20) throw error;
      config.port += 1;
    }
  }
}
async function main() {
  const config = loadConfig();
  const hub = new EventHub();
  const assets = new AssetStore(
    (s) => hub.broadcast({
      type: "assets",
      version: s.version,
      state: s.state,
      ...s.message ? { message: s.message } : {},
      ...s.progress !== void 0 ? { progress: s.progress } : {}
    })
  );
  const capture = new CaptureBroker(hub);
  const builds = new BuildService(new ProjectStore(), assets, hub, capture, config);
  await builds.init();
  const app = await createHttpServer({ builds, assets, hub, capture, config });
  await listen(app, config);
  if (config.mcpMode) {
    await startMcpServer({ builds, config });
    const note = existsSync12(config.webDist) ? "" : ' (run "pnpm build" once to enable the browser viewer)';
    process.stderr.write(`vibeschem: MCP ready; viewer on ${config.baseUrl}${note}
`);
  } else {
    process.stdout.write(`vibeschem listening on ${config.baseUrl}
`);
  }
}
process.on("unhandledRejection", (reason) => {
  const detail = reason instanceof Error ? reason.stack ?? reason.message : "a non-Error value";
  process.stderr.write(`vibeschem: unhandled promise rejection: ${detail}
`);
});
main().catch((error) => {
  process.stderr.write(
    `Fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}
`
  );
  process.exit(1);
});
