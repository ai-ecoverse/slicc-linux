import { runLauncher } from '@ai-ecoverse/slicc-runtime/launcher';
import { describe } from '@ai-ecoverse/slicc-runtime/sniff';

export const USAGE = 'usage: linux <program> [args...]';

export function check({ asked, info }) {
  if (!info) return asked.binfmt ? `${asked.file}: not an ELF file` : null;
  if (info.format !== 'elf') return `${asked.file}: not a Linux program (${describe(info)})`;
  return null;
}

export default function main(ctx) {
  return runLauncher(ctx, {
    facade: 'linux',
    name: 'linux',
    label: 'Linux box',
    usage: USAGE,
    check,
  });
}
