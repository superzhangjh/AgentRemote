import type { ComponentProps } from 'react';

import { AgentIcon } from '@/modules/agent-office/modals/AgentIcon';
import type { TaskRoleTemplate } from '@/shared/types';
import '@/modules/agent-office/modals/role.css';

type Ear = 'point' | 'long' | 'round' | 'horn' | 'antler' | 'flat' | 'tuft';
type Detail = 'mask' | 'stripe' | 'spots' | 'patch' | 'muzzle' | 'beak' | 'mane' | 'quills' | 'wool' | 'plain';
type Look = { fur: string; light: string; ear: Ear; detail: Detail; shirt: string };

// Every catalog animal has its own pixel silhouette, facial marks, or palette.
const LOOKS: Record<string, Look> = {
  cat: { fur: '#d8a56a', light: '#f4d3a2', ear: 'point', detail: 'stripe', shirt: '#5376a5' },
  dog: { fur: '#a77550', light: '#ebc696', ear: 'flat', detail: 'muzzle', shirt: '#638d6d' },
  fox: { fur: '#db743c', light: '#fff0cf', ear: 'point', detail: 'mask', shirt: '#586c9c' },
  rabbit: { fur: '#ddd4c8', light: '#f3e9df', ear: 'long', detail: 'plain', shirt: '#a27daa' },
  bear: { fur: '#896044', light: '#c59d70', ear: 'round', detail: 'muzzle', shirt: '#718d66' },
  panda: { fur: '#f1ece0', light: '#fffaf0', ear: 'round', detail: 'patch', shirt: '#555d75' },
  wolf: { fur: '#778597', light: '#d0d5d5', ear: 'point', detail: 'mask', shirt: '#7b6aa3' },
  lion: { fur: '#d8a64b', light: '#f8d98c', ear: 'round', detail: 'mane', shirt: '#597a98' },
  tiger: { fur: '#de8d45', light: '#f8d2a0', ear: 'round', detail: 'stripe', shirt: '#607b63' },
  leopard: { fur: '#d9af66', light: '#f8dc9e', ear: 'round', detail: 'spots', shirt: '#9b6d81' },
  otter: { fur: '#85674f', light: '#d5b68d', ear: 'round', detail: 'muzzle', shirt: '#548993' },
  raccoon: { fur: '#8d8b85', light: '#d8d4c8', ear: 'point', detail: 'mask', shirt: '#647193' },
  red_panda: { fur: '#bc6d42', light: '#f3d8ac', ear: 'point', detail: 'mask', shirt: '#537c72' },
  koala: { fur: '#a6aaa9', light: '#e2d9ce', ear: 'round', detail: 'muzzle', shirt: '#6688a4' },
  deer: { fur: '#b98d63', light: '#ead0aa', ear: 'antler', detail: 'spots', shirt: '#6f8c65' },
  moose: { fur: '#755d4a', light: '#b89871', ear: 'antler', detail: 'muzzle', shirt: '#7b719e' },
  horse: { fur: '#a57956', light: '#ddba8c', ear: 'point', detail: 'plain', shirt: '#588c88' },
  zebra: { fur: '#f2f0e9', light: '#fffaf3', ear: 'point', detail: 'stripe', shirt: '#647c9d' },
  cow: { fur: '#f0e7dc', light: '#e9bcc2', ear: 'horn', detail: 'patch', shirt: '#718b65' },
  sheep: { fur: '#e5dfd2', light: '#f3e6d1', ear: 'tuft', detail: 'wool', shirt: '#9b789e' },
  goat: { fur: '#c3ac8e', light: '#e8d7b9', ear: 'horn', detail: 'muzzle', shirt: '#697da4' },
  pig: { fur: '#e6abb3', light: '#f2c7cb', ear: 'point', detail: 'muzzle', shirt: '#648f85' },
  mouse: { fur: '#9c918b', light: '#dec7bc', ear: 'round', detail: 'plain', shirt: '#986d85' },
  hamster: { fur: '#d5a978', light: '#f1ddbe', ear: 'round', detail: 'patch', shirt: '#6087a3' },
  squirrel: { fur: '#ad7454', light: '#e4bf98', ear: 'tuft', detail: 'stripe', shirt: '#637f72' },
  hedgehog: { fur: '#91714d', light: '#dfc9a8', ear: 'tuft', detail: 'quills', shirt: '#8879a0' },
  monkey: { fur: '#98704c', light: '#e3b88b', ear: 'round', detail: 'muzzle', shirt: '#648b77' },
  gorilla: { fur: '#5b5655', light: '#a89d94', ear: 'round', detail: 'muzzle', shirt: '#697895' },
  penguin: { fur: '#333d4e', light: '#f5f0de', ear: 'flat', detail: 'beak', shirt: '#607b98' },
  owl: { fur: '#9d7450', light: '#e6cba4', ear: 'point', detail: 'beak', shirt: '#68856a' },
  duck: { fur: '#ece4ac', light: '#fff2bb', ear: 'flat', detail: 'beak', shirt: '#678b9c' },
  chicken: { fur: '#eee2c1', light: '#fff2db', ear: 'tuft', detail: 'beak', shirt: '#9a7b90' },
  eagle: { fur: '#655e55', light: '#f6eee0', ear: 'tuft', detail: 'beak', shirt: '#587b8e' },
};

/** Used by office identities and pickers for pixel animals, job outfits, rank backgrounds and actual Agent badges. */
export function AnimalAvatar({ animalId, size = 48, agent, role }: { animalId?: string | null; size?: number; agent?: ComponentProps<typeof AgentIcon>['agent']; role?: Pick<TaskRoleTemplate, 'kind' | 'presetId' | 'accessory' | 'level'> }) {
  const look = LOOKS[animalId ?? ''] ?? LOOKS.cat;
  const dark = '#37404c';
  const job = role?.presetId ?? '';
  const automatic = role?.kind === 'boss' ? 'leader' : /design/.test(job) ? 'designer' : /review|test|qa|quality/.test(job) ? 'reviewer' : /engineer|develop|architect|devops/.test(job) || role?.kind === 'solo' ? 'engineer' : 'none';
  const accessory = role?.accessory && role.accessory !== 'auto' ? role.accessory : automatic;
  const level = role ? role.level ?? (role.kind === 'boss' ? 3 : role.kind === 'solo' ? 2 : 1) : undefined;
  const shirt = accessory === 'leader' ? '#26354c' : accessory === 'engineer' ? '#e97724' : accessory === 'designer' ? '#8544ae' : accessory === 'reviewer' ? '#17887d' : look.shirt;
  const avatar = <svg className={`office-animal-avatar${level ? ` office-animal-level-${level}` : ''}`} data-accessory={accessory} data-level={level} width={size} height={size} viewBox="0 0 48 48" shapeRendering="crispEdges" aria-hidden="true">
    {level && <g className="office-avatar-background"><rect width="48" height="48" rx="6" fill={level === 3 ? '#f4dfb2' : level === 2 ? '#d8e6f5' : '#dcebe1'} />{level === 3 && <><rect x="3" y="3" width="3" height="3" fill="#cda654" /><rect x="42" y="3" width="3" height="3" fill="#cda654" /></>}{level === 2 && <><rect x="2" y="38" width="4" height="8" fill="#acc8e6" /><rect x="42" y="38" width="4" height="8" fill="#acc8e6" /></>}</g>}
    <rect x="13" y="34" width="22" height="12" fill={shirt} />
    <rect x="9" y="37" width="4" height="9" fill={look.fur} /><rect x="35" y="37" width="4" height="9" fill={look.fur} />
    <rect x="22" y="36" width="4" height="10" fill="#e8e0d3" /><rect x="23" y="38" width="2" height="5" fill="#b65f55" />
    {accessory === 'leader' && <g className="office-avatar-outfit"><path d="M13 34h8l3 7 3-7h8v12H13z" fill="#26354c" /><path d="m18 34 4 12h4l4-12-6 6z" fill="#f3f0de" /><rect x="23" y="37" width="3" height="9" fill="#cf4348" /></g>}
    {accessory === 'engineer' && <g className="office-avatar-outfit"><rect x="14" y="35" width="5" height="11" fill="#fff0a5" /><rect x="29" y="35" width="5" height="11" fill="#fff0a5" /><rect x="13" y="41" width="22" height="3" fill="#fff0a5" /></g>}
    {accessory === 'designer' && <g className="office-avatar-outfit"><rect x="16" y="35" width="16" height="11" fill="#f4c19e" /><rect x="18" y="39" width="4" height="4" fill="#e24e54" /><rect x="26" y="42" width="4" height="3" fill="#357ecc" /></g>}
    {accessory === 'reviewer' && <g className="office-avatar-outfit"><rect x="21" y="36" width="6" height="10" fill="#e1efe9" /><rect x="30" y="36" width="4" height="4" fill="#f4d776" /></g>}
    {look.ear === 'point' && <><rect x="8" y="7" width="7" height="11" fill={look.fur} /><rect x="10" y="9" width="3" height="5" fill={look.light} /><rect x="33" y="7" width="7" height="11" fill={look.fur} /><rect x="35" y="9" width="3" height="5" fill={look.light} /></>}
    {look.ear === 'long' && <><rect x="10" y="1" width="6" height="18" fill={look.fur} /><rect x="12" y="4" width="2" height="11" fill="#ddadb5" /><rect x="32" y="1" width="6" height="18" fill={look.fur} /><rect x="34" y="4" width="2" height="11" fill="#ddadb5" /></>}
    {look.ear === 'round' && <><rect x="7" y="9" width="10" height="10" fill={look.fur} /><rect x="10" y="12" width="4" height="4" fill={look.light} /><rect x="31" y="9" width="10" height="10" fill={look.fur} /><rect x="34" y="12" width="4" height="4" fill={look.light} /></>}
    {look.ear === 'flat' && <><rect x="6" y="14" width="7" height="11" fill={look.fur} /><rect x="35" y="14" width="7" height="11" fill={look.fur} /></>}
    {look.ear === 'horn' && <><rect x="10" y="5" width="4" height="12" fill="#e8d7ae" /><rect x="34" y="5" width="4" height="12" fill="#e8d7ae" /><rect x="7" y="14" width="7" height="6" fill={look.fur} /><rect x="34" y="14" width="7" height="6" fill={look.fur} /></>}
    {look.ear === 'antler' && <><rect x="10" y="2" width="3" height="15" fill="#765742" /><rect x="6" y="4" width="7" height="3" fill="#765742" /><rect x="7" y="9" width="6" height="3" fill="#765742" /><rect x="35" y="2" width="3" height="15" fill="#765742" /><rect x="35" y="4" width="7" height="3" fill="#765742" /><rect x="35" y="9" width="6" height="3" fill="#765742" /></>}
    {look.ear === 'tuft' && <><rect x="10" y="7" width="5" height="12" fill={look.fur} /><rect x="33" y="7" width="5" height="12" fill={look.fur} /><rect x="19" y="8" width="10" height="5" fill={look.light} /></>}
    {look.detail === 'mane' && <rect x="6" y="10" width="36" height="27" fill="#a46a39" />}
    {look.detail === 'quills' && <><rect x="6" y="9" width="36" height="8" fill="#574b3f" /><rect x="4" y="14" width="6" height="13" fill="#574b3f" /><rect x="38" y="14" width="6" height="13" fill="#574b3f" /></>}
    <rect x="10" y="13" width="28" height="20" fill={look.fur} /><rect x="8" y="18" width="32" height="11" fill={look.fur} />
    {look.detail === 'wool' && <><rect x="11" y="10" width="8" height="6" fill={look.light} /><rect x="20" y="9" width="9" height="6" fill={look.light} /><rect x="29" y="10" width="8" height="6" fill={look.light} /></>}
    {look.detail === 'mask' && <><rect x="11" y="19" width="11" height="8" fill={look.light} /><rect x="26" y="19" width="11" height="8" fill={look.light} /></>}
    {look.detail === 'patch' && <><rect x="12" y="18" width="11" height="10" fill={animalId === 'panda' ? dark : '#a37b6a'} /><rect x="28" y="21" width="7" height="6" fill={animalId === 'panda' ? dark : '#a37b6a'} /></>}
    {look.detail === 'stripe' && <><rect x="16" y="14" width="3" height="6" fill={animalId === 'zebra' ? dark : '#87543d'} /><rect x="23" y="13" width="3" height="6" fill={animalId === 'zebra' ? dark : '#87543d'} /><rect x="30" y="14" width="3" height="6" fill={animalId === 'zebra' ? dark : '#87543d'} /></>}
    {look.detail === 'spots' && <><rect x="14" y="16" width="3" height="3" fill="#8d633c" /><rect x="30" y="17" width="3" height="3" fill="#8d633c" /><rect x="11" y="28" width="3" height="3" fill="#8d633c" /><rect x="34" y="27" width="3" height="3" fill="#8d633c" /></>}
    {accessory === 'leader' && <g className="office-avatar-accessory"><path d="M10 4h5l4 6 5-9 5 9 4-6h5v13H10z" fill="#8c5823" /><path d="M12 6h2l5 7 5-9 5 9 5-7h2v9H12z" fill="#ffd34e" /><rect x="21" y="11" width="6" height="5" fill="#cf4348" /></g>}
    {accessory === 'engineer' && <g className="office-avatar-accessory"><rect x="13" y="3" width="22" height="11" fill="#ffcb35" /><rect x="9" y="8" width="30" height="8" fill="#ffcb35" /><rect x="6" y="14" width="36" height="4" fill="#95631d" /><rect x="21" y="3" width="6" height="11" fill="#fff2b3" /></g>}
    {accessory === 'designer' && <g className="office-avatar-accessory"><rect x="9" y="7" width="30" height="9" fill="#9944c3" /><rect x="14" y="3" width="21" height="7" fill="#bd6bd9" /><rect x="28" y="1" width="4" height="5" fill="#562777" /><rect x="8" y="14" width="30" height="4" fill="#562777" /></g>}
    <rect x="16" y="21" width="4" height="4" fill="#fff9e8" /><rect x="28" y="21" width="4" height="4" fill="#fff9e8" />
    <rect x="18" y="22" width="2" height="3" fill={dark} /><rect x="28" y="22" width="2" height="3" fill={dark} />
    {accessory === 'reviewer' && <g className="office-avatar-accessory" fill="none" stroke="#223746" strokeWidth="3"><rect x="12" y="19" width="11" height="9" /><rect x="25" y="19" width="11" height="9" /><path d="M23 22h2M8 22h4m24 0h4" /></g>}
    {look.detail === 'muzzle' && <rect x="18" y="27" width="12" height="6" fill={look.light} />}
    {look.detail === 'beak' ? <><rect x="20" y="27" width="8" height="4" fill="#e8a856" /><rect x="22" y="31" width="4" height="2" fill="#c78341" /></> : <><rect x="22" y="27" width="4" height="3" fill={animalId === 'pig' ? '#ba7680' : dark} /><rect x="23" y="31" width="2" height="2" fill="#755d55" /></>}
    {accessory === 'engineer' && <g className="office-avatar-tool" data-tool="wrench" transform="translate(-30 0)"><path d="M36 31h3v5h3v-5h3v8h-3v8h-6v-8h-3v-5h3z" fill="#344959" /><rect x="38" y="39" width="2" height="6" fill="#c7d9dd" /></g>}
    {accessory === 'designer' && <g className="office-avatar-tool" data-tool="palette" transform="translate(-30 0)"><rect x="34" y="34" width="12" height="11" fill="#f5cf8e" /><rect x="37" y="32" width="7" height="3" fill="#f5cf8e" /><rect x="35" y="35" width="3" height="3" fill="#df4850" /><rect x="41" y="35" width="3" height="3" fill="#347fd0" /><rect x="37" y="40" width="3" height="3" fill="#309b74" /></g>}
    {accessory === 'reviewer' && <g className="office-avatar-tool" data-tool="clipboard" transform="translate(-30 0)"><rect x="33" y="31" width="13" height="16" fill="#805333" /><rect x="35" y="33" width="9" height="12" fill="#fff9e7" /><rect x="37" y="30" width="5" height="4" fill="#506375" /><path d="m36 38 2 2 4-4" fill="none" stroke="#17887d" strokeWidth="2" /></g>}
  </svg>;
  return agent ? <span className="office-role-avatar" style={{ width: size, height: size }} aria-hidden="true">{avatar}<span className="office-avatar-agent"><AgentIcon agent={agent} size={Math.max(10, Math.min(18, Math.round(size * 0.4)))} /></span></span> : avatar;
}

