// The tool's branding, picked at build time with VITE_BRANDING (a folder in branding/, default three-pieces).
// A controller can also carry its seller's branding (Config.guiConfig seller entry), shown when present.
import { Config } from './proto';

export interface Branding {
  toolName: string;
  vendor: string;
  logoUrl: string;
  iconUrl: string;
  colors: { primary: string; warning: string; error: string };
  productNames: string[];
}

interface BrandingFile {
  toolName: string;
  vendor: string;
  logo: string;
  icon: string;
  colors: Branding['colors'];
  productNames?: string[];
}

const files = import.meta.glob<BrandingFile>('../branding/*/branding.json', { eager: true, import: 'default' });
const images = import.meta.glob<string>('../branding/*/*.png', { eager: true, import: 'default', query: '?url' });

export function loadBranding(name: string = import.meta.env.VITE_BRANDING || 'three-pieces'): Branding {
  const dir = `../branding/${name}/`;
  const file = files[dir + 'branding.json'];
  if (!file) throw new Error(`No branding called ${name} (looked for branding/${name}/branding.json)`);
  return {
    toolName: file.toolName,
    vendor: file.vendor,
    logoUrl: images[dir + file.logo],
    iconUrl: images[dir + file.icon],
    colors: file.colors,
    productNames: file.productNames ?? [],
  };
}

export interface SellerBranding {
  name: string;
  logoUrl?: string;
}

/** The seller entry a controller's config may carry (GuiConfig.seller) */
export function sellerBranding(main: Uint8Array): SellerBranding | undefined {
  try {
    const config = Config.toObject(Config.decode(main)) as {
      guiConfig?: { seller?: { name: string; logo?: Uint8Array } }[];
    };
    const seller = config.guiConfig?.find((g) => g.seller)?.seller;
    if (!seller) return undefined;
    const logoUrl = seller.logo?.length ? URL.createObjectURL(new Blob([new Uint8Array(seller.logo)])) : undefined;
    return { name: seller.name, logoUrl };
  } catch {
    return undefined;
  }
}
