// Base combat values for the Impactos / Umbrales system
const BASE_HITS = 6;      // Impactos every character starts with
// Tier by level: first level of each tier (Tier 1 = niv 1-3, 2 = 4-6 … 6 = 16-18, 7 = 19-21)
const TIER_START = [1, 4, 7, 10, 13, 16, 19];

// Tier of a character level (levels above the table stay at the highest tier)
function tierForLevel(level) {
    let tier = 1;
    TIER_START.forEach((start, i) => { if (level >= start) tier = i + 1; });
    return tier;
}
// "adv_stats" boost values (FUE/DES/…) → finalStats keys
const STAT_ABBR = { FUE: 'str', DES: 'dex', CON: 'con', INT: 'itl', SAB: 'wis', CAR: 'cha' };

// Define the main Vue instance
new Vue({
    el: '#app',                // Bind Vue to the element with id="app" in index.html
    components: {
        // Register custom components globally
    },
    data: {
        charactername: 'Nombre',
        level: 1,
        stats: {              // Initial attributes for a character
            str: { name: "FUE", value: 0 },
            dex: { name: "DES", value: 0 },
            con: { name: "CON", value: 0 },
            itl: { name: "INT", value: 0 },
            wis: { name: "SAB", value: 0 },
            cha: { name: "CAR", value: 0 }
        },
        talents: {},
        mytalents: {},
        ranks: {},
        myranks: [],
        archetypes: {},
        myarch: [],
        attributes: {},
        eqList: {
            armor: {},
            weapons: {},
            head: {},
            bag: []
        },
        equipment: {
            armor: {},
            mainHand: {},
            secondHand: {},
            head: {},
            bag: []
        },
        eqAtb: {},
        eqUpg: { weapons: {}, armor: {} },   // mejoras of weapons and armor (equipment-upgrades.json)
        // Hechizos: higher entity (god / patron / spirit) and the spells picked per grant
        patron: { name: '', domains: [], damage_type: '' },
        spellPicks: {},      // grant key ("<ability id>#<n>") → [spell ability ids]
        divinepatrons: {},
        arcanespecs: {},
        races: {},
        race: {},
        activeToggles: [],
        copyLabel: 'Copiar ficha (Markdown)',
        formKey: 0,
        // Taller de Raldamain (tools/taller.py): save sheets to data/statblocks
        tallerMode: false,
        fichaId: '',
        fichaLabel: '💾 Guardar ficha',
        // Opened by the Tablero (✎ Editar on a token's stat block): it gets the sheet by a message and
        // «Guardar en el token» gives it back. The browser's own Creador character is left as it was.
        tableroMode: new URLSearchParams(location.search).has('tablero') && window.parent !== window,
        tableroLabel: '💾 Guardar en el token',
        // The Mesa de Pruebas sets this so loading a file there never overwrites the Creador character
        noPersist: !!window.STATBLOCK_NO_PERSIST,
    },
    methods: {

        loadRanksFromWebsite: function () {
            const statNameMap = {
                'Fuerza': 'str', 'Destreza': 'dex', 'Constitución': 'con',
                'Inteligencia': 'itl', 'Sabiduría': 'wis', 'Carisma': 'cha',
                'FUE': 'str', 'DES': 'dex', 'CON': 'con',
                'INT': 'itl', 'SAB': 'wis', 'CAR': 'cha',
                'Constitucion': 'con', 'Sabiduria': 'wis'
            };
            const romanToNum = { 'I': 1, 'II': 2, 'III': 3, 'IV': 4, 'V': 5, 'VI': 6 };
            const toKebab = (name) => {
                return name.toLowerCase()
                    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                    .replace(/\s+/g, '-');
            };
            const getTypeFromTags = (tags) => {
                if (!tags || tags.length === 0) return 'Pasiva';
                if (tags.includes('Pasiva')) return 'Pasiva';
                if (tags.includes('Reacción')) return 'Reaccion';
                return 'Accion';
            };
            const getReserve = () => 'chi';
            const getMainStat = (statsArr) => {
                if (!statsArr || statsArr.length === 0) return 'cha';
                for (let s of statsArr) {
                    if (s.includes('/')) {
                        let parts = s.split('/').map(p => statNameMap[p.trim()]).filter(Boolean);
                        if (parts.length > 0) return parts.join('/');
                    }
                    if (statNameMap[s]) return statNameMap[s];
                }
                return 'cha';
            };
            // Main stat from the fundamentals ("Estadística principal: Sabiduría/Constitución + Rango",
            // "Modificador: Carisma o Constitución + Rango"): two stats → the higher one is used.
            // Ranks without that line fall back to their "stats" list.
            const rankMainStat = (rankData) => {
                const statWord = /(Fuerza|Destreza|Constituci[oó]n|Inteligencia|Sabidur[ií]a|Carisma)/gi;
                const fullName = { fuerza: 'str', destreza: 'dex', constitucion: 'con', 'constitución': 'con',
                    inteligencia: 'itl', sabiduria: 'wis', 'sabiduría': 'wis', carisma: 'cha' };
                for (const f of (rankData.fundamentals || [])) {
                    const text = f.replace(/<[^>]+>/g, '');
                    if (!/estad[ií]stica principal|modificador/i.test(text)) continue;
                    const keys = [...new Set((text.match(statWord) || []).map(w => fullName[w.toLowerCase()]))].filter(Boolean);
                    if (keys.length) return keys.slice(0, 2).join('/');
                }
                return getMainStat(rankData.stats || []);
            };
            const parseStatBoosts = (levels) => {
                let boosts = [];
                const boostPattern = /(?:Aumenta|Incrementa).*?estad[ií]stica\s+de\s+([\w\u00C0-\u024F]+).*?(?:en|por)\s+\+?(\d+)/i;
                const shortBoostPattern = /(?:Aumenta|Incrementa)\s+(?:tu\s+)?(?:estad[ií]stica\s+de\s+)?([\w\u00C0-\u024F]+).*?(?:en|por)\s+\+?(\d+)/i;
                for (let level of levels) {
                    if (level.passive) {
                        let text = level.passive;
                        let rankNum = romanToNum[level.rank] || 1;
                        let match = text.match(boostPattern) || text.match(shortBoostPattern);
                        if (match) {
                            let statName = match[1];
                            let mapped = statNameMap[statName];
                            if (mapped) {
                                boosts.push({ stat: mapped, rank: rankNum, boost: parseInt(match[2]) || 1 });
                            }
                        }
                    }
                }
                return boosts.length > 0 ? boosts : undefined;
            };

            const vm = this;
            fetch('/data/ranks_list.json')
                .then(r => r.json())
                .then(rankList => {
                    let promises = rankList.map(entry => {
                        return fetch('/data/ranks/' + entry.id + '.json')
                            .then(r => r.json())
                            .then(rankData => {
                                let rankId = rankData.id;
                                let attributeIds = [];

                                for (let level of (rankData.levels || [])) {
                                    let rankNum = romanToNum[level.rank] || 1;
                                    for (let ability of (level.abilities || [])) {
                                        // Unique per rank + level: the same name can appear in several
                                        // levels or ranks (e.g. two "Demostración Terrorífica" in Ira)
                                        let atbId = `${rankId}--${rankNum}--${toKebab(ability.name)}`;
                                        if (attributeIds.includes(atbId)) atbId += '--' + attributeIds.length;
                                        attributeIds.push(atbId);
                                        if (!(atbId in vm.attributes)) {
                                            let type = getTypeFromTags(ability.tags);
                                            let allTags = (ability.tags || []).join(', ');
                                            vm.$set(vm.attributes, atbId, {
                                                name: ability.name,
                                                id: atbId,
                                                type: type,
                                                description: ability.desc || '',
                                                rank: rankNum,
                                                skill: rankId,
                                                cost: ability.cost || '',
                                                uses: ability.uses || '',
                                                tags: allTags,
                                                empower: ability.empower || '',
                                                range: ability.range || '',
                                                area: ability.area || '',
                                                duration: ability.duration || '',
                                                crit: ability.crit || '',
                                                ...(ability.umbrales !== undefined ? { umbrales: ability.umbrales } : {}),
                                                ...(ability.hits     !== undefined ? { hits:     ability.hits     } : {}),
                                                ...(ability.chi      !== undefined ? { chi:      ability.chi      } : {}),
                                                ...(ability.show_mod !== undefined ? { show_mod: ability.show_mod } : {}),
                                                ...(ability.saves       !== undefined ? { saves:       ability.saves       } : {}),
                                                ...(ability.condition   !== undefined ? { condition:   ability.condition   } : {}),
                                                ...(ability.talpoints   !== undefined ? { talpoints:   ability.talpoints   } : {}),
                                                ...(ability.replace_mod !== undefined ? { replace_mod: ability.replace_mod } : {}),
                                                ...(ability.adv_stats   !== undefined ? { adv_stats:   ability.adv_stats   } : {}),
                                                ...(ability.spell_grants !== undefined ? { spell_grants: ability.spell_grants } : {}),
                                                ...(ability.reactions !== undefined ? { reactions: ability.reactions } : {}),
                                                ...(ability.toggle          !== undefined ? { toggle:          ability.toggle          } : {}),
                                ...(ability.resistances     !== undefined ? { resistances:     ability.resistances     } : {}),
                                ...(ability.immunities      !== undefined ? { immunities:      ability.immunities      } : {}),
                                ...(ability.vulnerabilities !== undefined ? { vulnerabilities: ability.vulnerabilities } : {}),
                                ...(ability.damage          !== undefined ? { damage:          ability.damage          } : {}),
                                ...(ability.damage_type     !== undefined ? { damage_type:     ability.damage_type     } : {}),
                                            });
                                        }
                                    }
                                }

                                let statsArr = rankData.stats || [];
                                let statBoosts = parseStatBoosts(rankData.levels || []);
                                // Character level that unlocks each rank level. Ranks with only
                                // three levels (Iniciado · Profesional · Maestro) unlock them as
                                // if they were I, III and V: at levels 1, 7 and 13.
                                const titles = (rankData.levels || []).map(l => String(l.title || '').trim().toLowerCase());
                                const threeTier = titles.join('|') === 'iniciado|profesional|maestro';
                                let rankEntry = {
                                    name: rankData.title,
                                    unlock: threeTier ? [1, 7, 13] : [1, 4, 7, 10, 13, 16],
                                    three_tier: threeTier,
                                    category: entry.category,
                                    stat: rankMainStat(rankData),
                                    reserve: getReserve(),
                                    rank: 0,
                                    freeranks: 0,
                                    max: rankData.levels ? rankData.levels.length : 6,
                                    attributes: attributeIds.join(',')
                                };
                                if (statBoosts) rankEntry.stats = statBoosts;
                                // Defensive roll of the rank ("Tiro defensivo" in the rank editor)
                                if (rankData.parry) {
                                    rankEntry.parry_tag = rankData.parry.tag || rankData.title;
                                    rankEntry.parry_name = rankData.parry.name || 'Parada mágica';
                                    rankEntry.parry_against = rankData.parry.against || '';
                                }


                                return { id: rankId, entry: rankEntry };
                            })
                            .catch(err => {
                                console.warn('Could not load rank: ' + entry.id, err);
                                return null;
                            });
                    });

                    Promise.all(promises).then(results => {
                        let ranks = {};
                        for (let r of results) {
                            if (r) ranks[r.id] = r.entry;
                        }
                        vm.ranks = ranks;
                    });
                })
                .catch(err => console.error('Error loading ranks list:', err));
        },
        getData: function (obj, source) {
            // Fetch the JSON file from the public directory
            fetch(source)
                .then(response => {
                    if (!response.ok) {
                        throw new Error('Network response was not ok ' + response.statusText);
                    }
                    return response.json(); // Parse it as a JSON object
                })
                .then(data => {
                    this[obj] = data;   // Assign the parsed data to the property
                })
                .catch(error => {
                    console.error("Error fetching the JSON: ", error);
                });
        },
        // The blank talents (all at 0), for a new character. Fetched: a character loaded
        // meanwhile (the Tablero's token sheet, a ficha…) keeps its own talents, not these.
        defaultTalents() {
            const gen = this.charGen = (this.charGen || 0) + 1;
            fetch('/data/builder/talents.json')
                .then(r => { if (!r.ok) throw new Error(r.statusText); return r.json(); })
                .then(data => { if (this.charGen === gen) this.mytalents = data; })
                .catch(err => console.error('Error fetching the talents: ', err));
        },
        getMod: function (talid) {
            if(!(talid in this.mytalents))
                return 0;
            mainstat = this.getMainStat(this.talents[talid].stat);
            if (this.finalStats[mainstat].value == "-")
                return "-";
            return this.mytalents[talid].level + this.finalStats[mainstat].value;
        },
        getMainStat: function (statstring) {
            res = statstring;
            if (statstring.includes("/")) {
                stv = statstring.split("/");
                if (this.finalStats[stv[0]].value < this.finalStats[stv[1]].value
                    || this.finalStats[stv[0]].value == "-") {
                    res = stv[1];
                }
                else {
                    res = stv[0]
                }
            }
            return res;
        },
        romanNum: function (num) {
            switch (num) {
                case 1: return "I";
                case 2: return "II";
                case 3: return "III";
                case 4: return "IV";
                case 5: return "V";
                case 6: return "VI";
                default: return "";
            }
        },
        getRank: function (id) {
            let res1 = 0;
            let res2 = 0;
            for (let i in this.myranks) {
                if (id == this.myranks[i].id && this.myranks[i].rank > res1) {
                    res1 = this.myranks[i].rank;
                    break;
                }
            }
            for (let i in this.myarch) {
                let arc = this.myarch[i];
                if ("modranks" in arc && arc.modranks.includes(id) && "rank" in arc && arc.rank > res1) {
                    res1 = (this.myarch[i].rank + 1);
                }
            }
            return Math.max(res1, res2);
        },
        replaceTag: function processString(str, rk, skill) {
            if (!(skill in this.ranks)) return str;
            let stat = this.finalStats[this.getMainStat(this.ranks[skill].stat)].value;
            const getDD = (rk) => {
                if (rk < 3) return "d6 ";
                else if (rk < 5) return "d8 ";
                else return "d10 ";
            }
            let result = str.replace(/RANGO/g, rk)
                .replace(/STAT/g, stat)
                .replace(/DD/g, getDD(rk))
            if (stat != "-")
                result = result.replace(/MOD/g, (rk + stat));
            else
                result = result.replace(/MOD/g, "NaN");
            const operationPattern = /(\d+)([\+\-\x\/])(\d+)/g;
            const complexPattern = /\((\d+)([\+\-\x\/])(\d+)\)x(\d+)/g;
            const calculateOperation = (match, leftOperand, operator, rightOperand) => {
                leftOperand = parseInt(leftOperand);
                rightOperand = parseInt(rightOperand);
                switch (operator) {
                    case '+':
                        return leftOperand + rightOperand;
                    case '-':
                        return leftOperand - rightOperand;
                    case 'x':
                        return leftOperand * rightOperand;
                    case '/':
                        return leftOperand / rightOperand;
                    default:
                        return match; // Return the original match if the operator is unknown
                }
            };
            result = result.replace(complexPattern, (match, left, operator, right, multiplier) => {
                const innerResult = calculateOperation(match, left, operator, right);
                return innerResult * parseInt(multiplier);
            });
            result = result.replace(operationPattern, calculateOperation);
            return result;
        },
        atbCatString: function (cat) {
            let obArray = this.myatb[cat];
            const rankInMap = (skill) => skill && skill in this.ranks;
            // **negrita**, *cursiva*, "- " lists and line breaks (assets/js/richtext.js)
            const rich = (t) => typeof formatRichText === 'function' ? formatRichText(t) : t;
            const attr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
            return obArray.map(obj => {
                // Combat states ("toggle"): a tick box before the name; ticking it applies the
                // state's buffs (advantage dice, damage, umbrales…) to the whole stat block
                let toggleBox = '';
                if (obj.toggle && obj.toggle.label) {
                    const on = this.isToggleActive(obj.toggle.label);
                    const tip = this.toggleBenefitText(obj);
                    toggleBox = `<input type="checkbox" class="sb-toggle" data-toggle="${attr(obj.toggle.label)}"${on ? ' checked' : ''}`
                        + ` title="${attr((on ? 'Desactivar ' : 'Activar ') + obj.toggle.label + (tip ? ' — ' + tip : ''))}"> `;
                }
                let formattedString = toggleBox + `<b${toggleBox && this.isToggleActive(obj.toggle.label) ? ' class="sb-toggle-on"' : ''}>${obj.name}</b>`;
                if (obj.condition)
                    formattedString += ` <span class="sb-cond${this.isToggleActive(obj.condition) ? ' on' : ''}" title="Pasiva condicional: se aplica mientras ${attr(obj.condition)} esté activo">⚡ con ${obj.condition}</span>`;
                let parenParts = [];
                if (obj.tags) parenParts.push(obj.tags);
                if (obj.cost) parenParts.push(`<span class="sb-cost">${obj.cost}</span>`);
                if (parenParts.length > 0)
                    formattedString += ` (${parenParts.join('; ')})`;
                let desc = rankInMap(obj.skill)
                    ? this.replaceTag(this.resolveRankText(rich(obj.description), obj.rank), obj.rank, obj.skill)
                    : rich(this.resolveWeaponDesc(obj));
                // Learned spells: damage/effects use the granting rank's main stat
                const spellStat = obj.spell_stat ? this.finalStats[this.getMainStat(obj.spell_stat)].value : undefined;
                desc = this.resolveStatTokens(desc, spellStat);
                const tagsArr = (obj.tags || '').split(',').map(t => t.trim());
                // Structured equipment weapon (equipment editor): damage dice + weapon stat
                const weapon = !rankInMap(obj.skill) && obj.damage ? this.weaponRoll(obj) : null;
                const isAttack = (rankInMap(obj.skill) || !!weapon) && tagsArr.includes('Ataque');
                // Modifier "+X": set per ability in the rank editor (show_mod);
                // by default on for "Ataque" abilities and abilities that force a save
                let modStr = null;
                if (rankInMap(obj.skill)) {
                    const showMod = obj.show_mod !== undefined
                        ? obj.show_mod
                        : (isAttack || !!(desc && desc.includes('debe superar')));
                    if (showMod) {
                        const mainStatKey = this.getMainStat(this.ranks[obj.skill].stat);
                        const mainStatVal = this.finalStats[mainStatKey].value;
                        // (a spell from an Infundida item: its modifier, unless the character's own is higher)
                        const floor = obj.mod_floor != null ? obj.mod_floor : null;
                        if (mainStatVal !== '-' || floor != null) {
                            const own = mainStatVal === '-' ? -Infinity : (obj.own_rank != null ? obj.own_rank : obj.rank) + mainStatVal;
                            const mod = floor != null ? Math.max(own, floor) : own;
                            const advCount = this.abilityAdvantageCount(obj);
                            const advBit = advCount > 0 ? '+' + advCount + 'd6' : '';
                            modStr = (mod >= 0 ? '+' + mod : String(mod)) + advBit;
                        }
                    }
                }
                if (weapon && obj.show_mod !== false && isAttack) modStr = weapon.modStr;
                // Inline resistances/immunities granted by this ability
                const extras = [];
                if (obj.resistances && obj.resistances.length > 0) extras.push(`Resistencia a ${obj.resistances.join(', ')}`);
                if (obj.immunities && obj.immunities.length > 0) extras.push(`Inmunidad a ${obj.immunities.join(', ')}`);
                if (extras.length > 0) desc = (desc ? desc + '. ' : '') + extras.join('. ');
                // Damage: the "Daño" field ("2d6 daño Fuego") with active boosts, or boosts
                // applied to damage written inside the description
                let dmgLabel = '';
                if (obj.damage) {
                    const dmgBoosts = this.getDamageBoosts(obj);
                    const plain = dmgBoosts.filter(b => !b.type).map(b => b.dice);
                    const baseDice = rankInMap(obj.skill) ? this.resolveStatTokens(obj.damage, spellStat)
                        : weapon ? `${obj.damage} + ${weapon.stat}` : obj.damage;
                    const boostedDice = plain.length > 0 ? this.applyDiceBoosts(baseDice, plain) : baseDice;
                    const typeStr = obj.damage_type ? ` ${obj.damage_type}` : '';
                    dmgLabel = `${boostedDice} daño${typeStr}${this.typedDamageText(dmgBoosts)}`;
                    if (obj.extra_damage) dmgLabel += obj.extra_damage.map(e => ' + ' + e).join('');   // (mejoras: Ígnea…)
                } else if (desc && /\d+d\d+(?:\s*[+\-]\s*\d+)?\s+daño/.test(desc)) {
                    const dmgBoosts = this.getDamageBoosts(obj);
                    const plain = dmgBoosts.filter(b => !b.type).map(b => b.dice);
                    if (plain.length > 0) desc = this.applyDamageBoosts(desc, plain);
                    const typed = this.typedDamageText(dmgBoosts);
                    // "2d8 + 4 daño Cortante" → "2d8 + 4 daño Cortante + 1d6 daño Radiante"
                    if (typed) desc = desc.replace(/(\d+d\d+(?:\s*[+\-]\s*\d+)*\s+daño(?:\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]*)?)/, '$1' + typed);
                }
                if (isAttack) {
                    // Attacks: "+X para atacar, alcance, área, 2d6 daño Fuego, duración. Descripción"
                    const head = [];
                    if (modStr) head.push(`<b>${modStr}</b> para atacar`);
                    if (obj.range) head.push(obj.range);
                    if (obj.area) head.push(obj.area);
                    if (dmgLabel) head.push(dmgLabel);
                    if (obj.duration) head.push(obj.duration);
                    // Recarga: "Recarga (2 Acciones) tras 6 disparos"
                    let reloadStr = '';
                    if (obj.weapon_reload) {
                        const r = obj.weapon_reload;
                        const acc = `${r.actions} ${r.actions === 1 ? 'Acción' : 'Acciones'}`;
                        reloadStr = `<b>Recarga</b> (<span class="sb-cost">${acc}</span>) `
                            + (r.shots === 1 ? 'tras cada disparo' : `tras ${r.shots} disparos`);
                    }
                    const body = [head.join(', '), reloadStr, desc].filter(Boolean).join('. ');
                    if (body) formattedString += ': ' + body;
                } else {
                    // Other abilities: "alcance, área, duración, +X — 2d6 daño Fuego — Descripción"
                    let descParts = [];
                    if (obj.range) descParts.push(obj.range);
                    if (obj.area) descParts.push(obj.area);
                    if (obj.duration) descParts.push(obj.duration);
                    if (dmgLabel) desc = desc ? `${dmgLabel} — ` + desc : dmgLabel;
                    if (modStr) desc = `<b>${modStr}</b> — ` + desc;
                    if (desc) descParts.push(desc);
                    if (descParts.length > 0)
                        formattedString += ': ' + descParts.join(', ');
                }
                if (obj.crit) {
                    let crit = rankInMap(obj.skill)
                        ? this.resolveStatTokens(this.replaceTag(this.resolveRankText(rich(obj.crit), obj.rank), obj.rank, obj.skill), spellStat)
                        : obj.crit;
                    formattedString += ` Crítico: ${crit}`;
                }
                if (obj.empower) {
                    let empower = rankInMap(obj.skill)
                        ? this.resolveStatTokens(this.replaceTag(this.resolveRankText(rich(obj.empower), obj.rank), obj.rank, obj.skill), spellStat)
                        : obj.empower;
                    formattedString += ` <i><span class="sb-empower">Empoderar</span> (<span class="sb-cost">1 chi</span> · máx. 2×): ${empower}</i>`;
                }
                return formattedString;
            }).join("<br><br>");
        },
        formatCharacterInfo() {
            let toMd = (text) => {
                return text
                    .replace(/<br><br>/g, "\n\n")
                    .replace(/<ul[^>]*>/g, "\n").replace(/<\/ul>/g, "\n")
                    .replace(/<li>(.*?)<\/li>/g, "- $1\n")
                    .replace(/<br>/g, "\n")
                    .replace(/<strong>(.*?)<\/strong>/g, "**$1**")
                    .replace(/<em>(.*?)<\/em>/g, "_$1_")
                    .replace(/<b[^>]*>(.*?)<\/b>/g, "**$1**")
                    .replace(/<i>(.*?)<\/i>/g, "_$1_")
                    .replace(/<[^>]+>/g, '');
            };
            let progSect = () => {
                let ms = [];
                if (this.rkString)
                    ms.push(`**Rangos:** ${this.rkString}`);
                if (this.talstring)
                    ms.push(`**Talentos:** ${this.talstring}`);
                if (this.arcString)
                    ms.push(`**Arquetipos:** ${this.arcString}`);
                if (this.equipmentString)
                    ms.push(`**Equipamiento:** ${this.equipmentString}`);
                return ms.join('\n');
            };
            let midSect = () => {
                let ms = [];
                if (this.resistances.resistances)
                    ms.push(`**Resistencias:** ${this.resistances.resistances}`);
                if (this.resistances.supresist)
                    ms.push(`**Resistencias Superiores:** ${this.resistances.supresist}`);
                if (this.resistances.immunities)
                    ms.push(`**Inmunidades:** ${this.resistances.immunities}`);
                if (this.resistances.vulnerabilities)
                    ms.push(`**Vulnerabilidades:** ${this.resistances.vulnerabilities}`);
                return ms.join('\n');
            }
            const fs = this.finalStats;
            const reactions = [toMd(this.defenseReactions), toMd(this.atbCatString("reactions"))].filter(Boolean).join('\n\n');
            // Construct the formatted text (same layout as enemy / playtest hero stat blocks)
            return `
# ${this.charactername} (niv ${this.level} · Tier ${this.tier})

**Impactos:** ${this.hits}\t|\t**Chi:** ${this.reserves.chi}\t|\t**Cordura:** ${this.san}${this.shieldCounters > 0 ? `\t|\t**Escudos:** ${this.shieldCounters}` : ''}

****

**FUE** ${fs.str.value}\t**DES** ${fs.dex.value}\t**CON** ${fs.con.value}\t**INT** ${fs.itl.value}\t**SAB** ${fs.wis.value}\t**CAR** ${fs.cha.value}

****

${progSect()}

****

${[
    `**Umbrales de Daño**: ${this.umbralString}`,
    `**Tiros de Salvación:** FÍS ${this.savingThrows.fisico}, VOL ${this.savingThrows.voluntad}, MEN ${this.savingThrows.mental}`,
    midSect(),
    `**Velocidad:** Paso 1`,
    `**Iniciativa:** ${this.initiative}`
].filter(Boolean).join('\n')}

****

## Pasivas

${toMd(this.atbCatString("passive"))}

## Acciones (${this.actions})

${toMd(this.atbCatString("actions"))}

## Reacciones (${this.reactionCount})

${reactions}
        `;
        },

        copyStatBlock() {
            const text = this.formatCharacterInfo().trim() + '\n';
            const done = (ok) => {
                this.copyLabel = ok ? 'Ficha copiada ✓' : 'No se pudo copiar';
                setTimeout(() => { this.copyLabel = 'Copiar ficha (Markdown)'; }, 2000);
            };
            if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
            else done(false);
        },
        characterData() {
            return {
                name: this.charactername,
                level: this.level,
                race: this.race,
                stats: this.stats,
                talents: this.mytalents,
                ranks: this.myranks,
                spells: { patron: this.patron, picks: this.spellPicks },
                equipment: this.equipment,
                archetypes: this.myarch,
            };
        },
        // Keeps the Creador character in localStorage (read back on load and by the Mesa de Pruebas)
        persistCharacter() {
            if (this.noPersist) return;
            try { localStorage.setItem("currentCharacter", JSON.stringify(this.characterData())); } catch (e) { }
        },
        downloadCharacterInfo() {
            const character = this.characterData();
            const blob = new Blob([JSON.stringify(character, null, 2)], { type: 'application/json' });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `${this.charactername}.json`;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
        },
        sumAllKeys(key, arr) {
            res = 0;
            for (let i in arr) {
                val = arr[i];
                if (key in val) {
                    kr = val[key];
                    if (typeof kr === 'number')
                        res += kr;
                    else if (typeof kr === 'string' && val.skill && val.rank)
                        res += Number.parseInt(this.replaceTag(kr, val.rank, val.skill));
                    else
                        break;
                }
            }
            return res;
        },
        // Rank category names compared loosely: no accents or case, and the
        // data's "Arcano" is the ranks' category "Arcana"
        categoryKey(c) {
            const k = String(c || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
            return { arcano: 'arcana' }[k] || k;
        },
        // Rank ids a spell grant can draw from: "patron" (entity domains), "cat:Arcano", "rank:magia_mental"
        spellSourceRanks(sources) {
            const out = new Set();
            for (const src of sources) {
                if (src === 'patron') (this.patron.domains || []).forEach(d => out.add(d));
                else if (src.startsWith('cat:')) {
                    const cat = this.categoryKey(src.slice(4));
                    Object.keys(this.ranks).forEach(r => { if (this.categoryKey(this.ranks[r].category) === cat) out.add(r); });
                }
                else if (src.startsWith('rank:')) out.add(src.slice(5));
                else out.add(src);
            }
            return [...out];
        },
        // "+(RANGO/3+1)d6" → "+1d6" at Rank I-II, "+2d6" at III-V, "+3d6" at VI (rounded down)
        resolveDiceFormula(str, rk) {
            if (!str) return str;
            return String(str).replace(/\(([^()]*RANGO[^()]*)\)/gi, (m, expr) => {
                const e = expr.replace(/RANGO/gi, rk || 0).replace(/[x×]/g, '*');
                if (!/^[\d+\-*/ .]+$/.test(e)) return m;
                try { return String(Math.max(0, Math.floor(Function('return (' + e + ')')()))); } catch (err) { return m; }
            });
        },
        // Resolves a number or a rank formula ("RANGO+1") for the ability that owns it
        evalRankValue(value, owner) {
            if (typeof value === 'number') return value;
            if (owner && owner.skill && owner.rank && owner.skill in this.ranks)
                return Number.parseInt(this.replaceTag(String(value), owner.rank, owner.skill));
            return Number.parseInt(value);
        },
        // "Acrobacias +3, Sigilo +5+1d6": a talent's roll (stat + level, and the Ventaja its
        // abilities give as d6) with the sign attached, so the Mesa and the Tablero can roll it
        talentRolls(trainedOnly) {
            const ts = [];
            for (let key in this.mytalents) {
                if (trainedOnly && !(this.mytalents[key].level > 0)) continue;
                const statKey = this.talents[key] ? this.getMainStat(this.talents[key].stat) : null;
                const adv = statKey ? this.abilityAdvantageCount({ tags: 'Habilidad' }, [statKey]) : 0;
                const m = this.getMod(key);
                const mod = m === '-' ? '–' : (m >= 0 ? '+' + m : String(m));
                ts.push(this.mytalents[key].name + " " + mod + (adv > 0 && m !== '-' ? '+' + adv + 'd6' : ''));
            }
            return ts.join(", ");
        },
        // A number the race gives (Razas tab of the rank editor): extra "ranks" or "chi".
        // From the race as it is now (a saved character keeps an older copy of its race);
        // no race chosen is Humano, the default (the race picker already shows it).
        raceBonus(key) {
            const race = this.race && this.race.name ? this.race : null;
            const now = race ? (Object.values(this.races || {}).find(r => r && r.name === race.name) || race)
                : ((this.races || {}).humano || {});
            const v = Number(now[key]);
            return Number.isFinite(v) ? v : 0;
        },
        setRace(id) {
            if (id in this.races) {
                this.race = this.races[id];
            }
        },
        updateCostAndUses(attributeObject) {
            if (attributeObject.hasOwnProperty("cost") && attributeObject.cost !== "") {
                let cost = attributeObject.cost;
                let uses = "";
                if (cost.includes("Chi")) {
                    cost = cost.replace(/(\s*(y|o)?\s*\d+\s*Chi)/g, '').trim();
                    uses = "1/Ronda";
                }
                attributeObject.cost = cost;
                attributeObject.uses = uses;
            }
            return attributeObject;
        },
        loadCharacterFromFile() {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json,.txt';
            input.onchange = (e) => {
                const file = e.target.files[0];
                if (!file) return;
                const reader = new FileReader();
                reader.onload = (event) => {
                    try {
                        const character = JSON.parse(event.target.result);
                        this.loadCharacter(character);
                    } catch (err) {
                        alert('Error al cargar el archivo: formato inválido.');
                    }
                };
                reader.readAsText(file);
            };
            input.click();
        },
        // ── Mejoras (equipment-upgrades.json): upgrades added to the armor or a weapon ──
        // The kind of upgrades a slot takes: weapons in the hands, armor on the body
        upgradeCat(slot) {
            return slot === 'armor' ? 'armor' : (slot === 'mainHand' || slot === 'secondHand') ? 'weapons' : null;
        },
        // The upgrades that apply to the item in a slot: [{ id, ...upgrade }]. Unknown ids, the
        // magical ones on a firearm, repeats and a second one of a group (Material Superior…) don't.
        itemUpgrades(slot) {
            const cat = this.upgradeCat(slot), it = (this.equipment || {})[slot];
            if (!cat || !it || !it.name || !Array.isArray(it.upgrades) || !this.itemUsable(cat, it)) return [];
            const list = (this.eqUpg && this.eqUpg[cat]) || {};
            const firearm = cat === 'weapons' && this.itemIsFirearm(it);
            const res = [], groups = new Set();
            for (const id of it.upgrades) {
                const u = list[id];
                if (!u || res.some(x => x.id === id) || (firearm && u.magical) || (u.group && groups.has(u.group))
                    || this.unmetRequirements(u).length) continue;
                if (u.group) groups.add(u.group);
                res.push({ id, ...u });
            }
            return res;
        },
        // An item as the current equipment list has it (a sheet keeps a copy, maybe older)
        itemDef(cat, it) {
            if (!it || !it.name) return null;
            const list = (this.eqList && this.eqList[cat]) || {};
            return Object.values(list).find(d => d && (it.eqab ? d.eqab === it.eqab && d.name === it.name : d.name === it.name))
                || Object.values(list).find(d => d && d.name === it.name) || it;
        },
        slotCat(slot) { return slot === 'armor' ? 'armor' : slot === 'head' ? 'head' : slot === 'bag' ? 'bag' : 'weapons'; },
        // Stat requirements ("requires": [{ stat: 'itl', min: 3 }]) the character doesn't meet: [text…]
        unmetRequirements(obj) {
            const req = obj && Array.isArray(obj.requires) ? obj.requires : [];
            const bs = this.baseStats;
            return req.filter(r => r && r.stat in bs && (bs[r.stat].value === '-' || bs[r.stat].value < (Number(r.min) || 0)))
                .map(r => `${bs[r.stat].name} ${Number(r.min) || 0}+`);
        },
        requirementText(obj) {
            const req = obj && Array.isArray(obj.requires) ? obj.requires : [];
            const bs = this.baseStats;
            return req.filter(r => r && r.stat in bs).map(r => `${bs[r.stat].name} ${Number(r.min) || 0}+`).join(', ');
        },
        // An item works only if its requirements are met (else its abilities, mejoras and spells don't apply)
        itemUsable(cat, it) {
            const def = this.itemDef(cat, it);
            return !def || !this.unmetRequirements(def).length;
        },
        // The PE (Puntos de Equipo) of an item, from the current list when it is still there
        itemBaseEp(cat, it) {
            const def = this.itemDef(cat, it);
            return def ? Number(def.ep) || 0 : 0;
        },
        itemEp(slot) {
            const cat = slot === 'armor' ? 'armor' : slot === 'head' ? 'head' : 'weapons';
            return this.itemBaseEp(cat, (this.equipment || {})[slot])
                + this.itemUpgrades(slot).reduce((n, u) => n + (Number(u.ep) || 0), 0);
        },
        // The upgrades of a slot's item as a passive on the stat block: what each does, and
        // the umbrales, Chi and actions they give (added like any passive's)
        upgradesAbility(slot) {
            const ups = this.itemUpgrades(slot);
            if (!ups.length) return null;
            const umbrales = [];
            for (const u of ups) for (const x of (u.umbrales || [])) umbrales.push({ ...x });
            // Ignífuga, Invernal, Arcana: that umbral rises by the armor's own base Físico umbral
            // (Ligera 2, Media 4, Pesada 6, Completa 8), upgrades not counted
            const it = this.equipment[slot];
            const def = Object.values((this.eqList && this.eqList.armor) || {}).find(d => d && d.name === it.name) || it;
            const phys = (def.umbrales || []).filter(x => String(x.categories || '').split(',').map(c => c.trim()).includes('Físico'))
                .reduce((n, x) => n + (Number(x.value) || 0), 0) || (def.def != null ? Number(def.def) || 0 : 0);
            for (const u of ups) if (u.umbral_mirror && phys > 0) umbrales.push({ value: phys, categories: u.umbral_mirror });
            const sum = (k) => ups.reduce((n, u) => n + (Number(u[k]) || 0), 0);
            const ab = {
                name: `Mejoras de ${this.equipment[slot].name}`, type: 'Pasiva', tags: 'Objeto, Mejora',
                description: ups.map(u => `- **${u.name}**${u.description ? ': ' + u.description : ''}`).join('\n'),
            };
            if (umbrales.length) ab.umbrales = umbrales;
            if (sum('chi')) ab.chi = sum('chi');
            if (sum('actions')) ab.actions = sum('actions');
            for (const k of ['resistances', 'immunities']) {
                const all = ups.reduce((l, u) => l.concat(Array.isArray(u[k]) ? u[k] : []), []);
                if (all.length) ab[k] = all;
            }
            return ab;
        },
        // Damage dice up the ladder: 1d6 → 1d8 → 1d10 → 2d6 → 2d8 → 2d10 → 3d8 → 3d10 → 3d12.
        // Dice off the ladder (3d6…) start from the step just below their average.
        stepDice(dice, steps) {
            const LADDER = ['1d6', '1d8', '1d10', '2d6', '2d8', '2d10', '3d8', '3d10', '3d12'];
            const m = String(dice || '').match(/^\s*(\d*)d(\d+)\s*$/i);
            if (!m || !steps) return dice;
            const n = Number(m[1] || 1), sides = Number(m[2]);
            const avg = (d) => { const [c, f] = d.split('d').map(Number); return c * (f + 1) / 2; };
            let at = LADDER.indexOf(`${n}d${sides}`);
            if (at < 0) {
                const a = n * (sides + 1) / 2;
                at = LADDER.reduce((best, d, i) => avg(d) <= a ? i : best, -1);
                if (at < 0) at = -1;   // (below 1d6: the first step is 1d6)
            }
            return LADDER[Math.min(LADDER.length - 1, at + steps)];
        },
        // Styles of a weapon (Coloso / Duelo / Asesino; several allowed). The current
        // equipment list wins over the copy saved in the sheet; old sheets use "style".
        weaponDef(weapon) {
            const list = (this.eqList && this.eqList.weapons) || {};
            return Object.values(list).find(w => w && (weapon.eqab ? w.eqab === weapon.eqab : w.name === weapon.name)) || weapon;
        },
        // Recarga of a weapon: { actions, shots } or null
        weaponReload(weapon) {
            if (!weapon || !weapon.name) return null;
            const r = this.weaponDef(weapon).reload;
            return r && r.shots > 0 ? r : null;
        },
        weaponStyles(weapon) {
            if (!weapon || !weapon.name) return [];
            const legacy = { heavy: ['coloso'], duelist: ['duelo'], light: ['asesino'], ranged: ['asesino'],
                             flex: ['coloso', 'duelo', 'asesino'], shield: [] };
            const src = this.weaponDef(weapon);
            if (Array.isArray(src.styles)) return src.styles;
            return src.style ? (legacy[src.style] || []) : [];
        },
        // Best modifier among the styles: { mod, stat, statKey, style } (style = null with no styles)
        bestWeaponStyle(styles, missing) {
            const fs = this.finalStats;
            const strV = fs.str.value === '-' ? missing : fs.str.value;
            const dexV = fs.dex.value === '-' ? missing : fs.dex.value;
            const best = strV >= dexV ? { stat: strV, statKey: 'str' } : { stat: dexV, statKey: 'dex' };
            const opts = {
                coloso:  { stat: strV, statKey: 'str', rk: this.getRank('estilo_coloso') },
                duelo:   { ...best, rk: this.getRank('estilo_duelista') },
                asesino: { stat: dexV, statKey: 'dex', rk: this.getRank('estilo_asesino') },
            };
            let res = null;
            for (const s of styles || []) {
                const o = opts[s];
                if (o && (!res || o.stat + o.rk > res.mod)) res = { mod: o.stat + o.rk, stat: o.stat, statKey: o.statKey, style: s };
            }
            return res || { mod: best.stat, stat: best.stat, statKey: best.statKey, style: null };
        },
        // Armas de Fuego: no Ira / Mente Desencadenada, no infusions or modifier swaps
        isFirearm(obj) {
            return /arma de fuego/i.test(String((obj && obj.tags) || ''));
        },
        itemIsFirearm(weapon) {
            if (!weapon || !weapon.name) return false;
            return String(this.weaponDef(weapon).eqab || '').split(',').map(x => x.trim())
                .some(id => this.eqAtb && this.eqAtb[id] && this.isFirearm(this.eqAtb[id]));
        },
        firearmIgnores(ab) {
            return ['ira', 'mente_desencadenada'].includes(ab && ab.skill);
        },
        weaponMod(weapon) {
            const styles = this.weaponStyles(weapon);
            if (!styles.length) return null;
            let mod = this.bestWeaponStyle(styles, -99).mod;
            // "Usar el modificador de este rango" → Tiros de arma (attacks and weapon Parada)
            const repl = this.itemIsFirearm(weapon) ? null : this.modReplacements['Arma'];
            if (repl && repl.value > mod) mod = repl.value;
            return mod >= 0 ? `+${mod}` : `${mod}`;
        },
        // "Nueva ficha": back to an empty character (asks first)
        // ---- Taller de Raldamain ---------------------------------------------
        // Only when the page is served by tools/taller.py (it answers /api/taller):
        // ?ficha=<id> loads data/statblocks/<id>.json, ?ficha=new starts a blank one.
        async initTaller() {
            try {
                const r = await fetch('/api/taller', { cache: 'no-store' });
                if (!r.ok) return;
                this.tallerMode = !!(await r.json()).ok;
            } catch (e) { return; }
            const ficha = new URLSearchParams(location.search).get('ficha');
            if (ficha === 'new') {
                this.fichaId = '';
                this.loadCharacter(this.blankCharacter());
                this.defaultTalents();
            } else if (ficha) {
                const r = await fetch('/api/fichas/' + encodeURIComponent(ficha), { cache: 'no-store' });
                if (r.ok) { this.loadCharacter(await r.json()); this.fichaId = ficha; }
                else alert('No se encontró la ficha «' + ficha + '».');
            }
        },
        async saveFicha() {
            const suggested = this.fichaId || (this.charactername || 'ficha').toLowerCase()
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            let id = this.fichaId;
            if (!id) {
                id = (prompt('Nombre del archivo de la ficha (data/statblocks/<id>.json):', suggested) || '').trim();
                if (!id) return;
                const exists = await fetch('/api/fichas/' + encodeURIComponent(id), { cache: 'no-store' });
                if (exists.ok && !confirm('Ya existe la ficha «' + id + '». ¿Sobrescribirla?')) return;
            }
            const r = await fetch('/api/fichas/' + encodeURIComponent(id), {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(this.characterData()),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) { alert('No se pudo guardar: ' + (d.error || r.status)); return; }
            this.fichaId = id;
            history.replaceState(null, '', location.pathname + '?ficha=' + encodeURIComponent(id));
            this.fichaLabel = '✓ Guardada';
            setTimeout(() => { this.fichaLabel = '💾 Guardar ficha'; }, 2000);
        },
        saveToTablero() {
            this.tableroLabel = 'Guardando…';
            window.parent.postMessage({ type: 'creador-save', data: this.characterData() }, location.origin);
        },
        initTableroMode() {
            window.addEventListener('message', e => {
                if (e.origin !== location.origin || e.source !== window.parent || !e.data) return;
                if (e.data.type === 'creador-load' && e.data.data) this.loadCharacter(e.data.data);
                else if (e.data.type === 'creador-saved') {
                    this.tableroLabel = e.data.ok ? '✓ Guardada en el token' : '✗ No se pudo guardar';
                    if (e.data.error) alert('No se pudo guardar: ' + e.data.error);
                    setTimeout(() => { this.tableroLabel = '💾 Guardar en el token'; }, 2500);
                }
            });
            window.parent.postMessage({ type: 'creador-ready' }, location.origin);
        },
        blankCharacter() {
            return {
                name: 'Nombre', level: 1, race: {},
                stats: {
                    str: { name: "FUE", value: 0 }, dex: { name: "DES", value: 0 }, con: { name: "CON", value: 0 },
                    itl: { name: "INT", value: 0 }, wis: { name: "SAB", value: 0 }, cha: { name: "CAR", value: 0 }
                },
                talents: {}, ranks: [], archetypes: [], spells: {},
                equipment: { armor: {}, mainHand: {}, secondHand: {}, head: {}, bag: [] },
            };
        },
        resetCharacter() {
            if (!confirm('¿Borrar la ficha actual y empezar una nueva? Esta acción no se puede deshacer (descarga la ficha antes si quieres conservarla).')) return;
            this.loadCharacter({
                name: 'Nombre', level: 1, race: {},
                stats: {
                    str: { name: "FUE", value: 0 }, dex: { name: "DES", value: 0 }, con: { name: "CON", value: 0 },
                    itl: { name: "INT", value: 0 }, wis: { name: "SAB", value: 0 }, cha: { name: "CAR", value: 0 }
                },
                talents: {}, ranks: [], archetypes: [], spells: {},
                equipment: { armor: {}, mainHand: {}, secondHand: {}, head: {}, bag: [] },
            });
            this.defaultTalents();
        },
        loadCharacter(character) {
            this.activeToggles = [];
            this.formKey++;   // re-mount the form tabs so their pickers show the loaded values
            this.charactername = character["name"];
            this.level = character["level"];
            this.race = character["race"];
            this.stats = character["stats"];
            this.charGen = (this.charGen || 0) + 1;   // (a blank-talents fetch still on its way: dropped)
            if (character["talents"] && Object.keys(character["talents"]).length) this.mytalents = character["talents"];
            else this.defaultTalents();
            this.myranks = character["ranks"];
            const sp = character["spells"] || {};
            this.patron = sp.patron ? { name: '', domains: [], damage_type: '', ...sp.patron } : { name: '', domains: [], damage_type: '' };
            this.spellPicks = sp.picks || {};
            this.equipment = character["equipment"];
            this.myarch = character["archetypes"];
        },
        isToggleActive(name) {
            return this.activeToggles.includes(name);
        },
        toggleAbility(name) {
            const idx = this.activeToggles.indexOf(name);
            if (idx >= 0) this.activeToggles.splice(idx, 1);
            else this.activeToggles.push(name);
        },
        toggleBenefitText(ab) {
            const t = ab.toggle;
            const parts = [];
            if (t.adv_all) parts.push('Ventaja en todos los tiros');
            else if (t.adv && t.adv.length > 0) parts.push('Vent: ' + t.adv.join(', '));
            if (t.adv_tags && t.adv_tags.length > 0) parts.push('+1d6 ' + t.adv_tags.join('/'));
            if (t.saves && t.saves.length > 0) parts.push('Salv: ' + t.saves.join(', '));
            if (t.dice_up && t.dice_up.length > 0) parts.push('+1 dado de daño: ' + t.dice_up.join(', '));
            if (t.adv_stats && t.adv_stats.length > 0) parts.push('+1d6 con ' + t.adv_stats.join('/'));
            if (t.damage) { const b = this.damageBoostOf(ab); parts.push('Daño: ' + b.dice + (b.type ? ' ' + b.type : '')); }
            if (t.umbrales && t.umbrales.length > 0)
                parts.push('Umbral ' + t.umbrales.map(u => '+' + u.value + ' ' + (u.categories || 'General')).join(', '));
            if (t.hits) parts.push('+' + t.hits + ' Imp');
            if (t.stat_min != null) parts.push('Est≥' + t.stat_min);
            if (t.ce) parts.push('CE+' + (typeof t.ce === 'string' && t.ce.toLowerCase() === 'rango' ? 'Rango' : t.ce));
            if (t.resistances && t.resistances.length > 0) parts.push('Res: ' + t.resistances.join(', '));
            if (t.immunities && t.immunities.length > 0) parts.push('Inm: ' + t.immunities.join(', '));
            return parts.join(' · ');
        },
        applyDamageBoosts(desc, boosts) {
            if (!boosts.length || !desc) return desc;
            // Match the damage dice specifically: NdX (optional +/- modifier) daño
            // This skips any NdX that appears in the attack modifier prefix
            const dmgRegex = /(\d+)(d\d+)((?:\s*[+\-]\s*\d+)*)\s+daño/;
            const match = dmgRegex.exec(desc);
            if (!match) return desc;
            let count = parseInt(match[1]);
            const dieType = match[2];
            const literalExtra = [];
            for (const boost of boosts) {
                const b = boost.trim();
                if (/\+\d*\s*dado/i.test(b)) {
                    const n = parseInt((b.match(/\+(\d+)/) || ['', '1'])[1]);
                    count += n;
                } else {
                    const m = b.match(/\+?(\d+d\d+)/i);
                    if (m) literalExtra.push(m[1]);
                }
            }
            let newDice = count + dieType;
            if (literalExtra.length > 0) newDice += '+' + literalExtra.join('+');
            // Replace only the dice part (NdX), leaving the modifier and "daño" intact
            const diceStr = match[1] + match[2];
            return desc.substring(0, match.index) + newDice + desc.substring(match.index + diceStr.length);
        },
        applyDiceBoosts(diceStr, boosts) {
            if (!boosts.length || !diceStr) return diceStr;
            const match = /^(\d+)(d\d+)((?:\s*[+\-]\s*\d+)*)$/.exec(diceStr.trim());
            if (!match) return diceStr;
            let count = parseInt(match[1]);
            const dieType = match[2];
            const modifier = match[3];
            const literalExtra = [];
            for (const boost of boosts) {
                const b = boost.trim();
                if (/\+\d*\s*dado/i.test(b)) {
                    const n = parseInt((b.match(/\+(\d+)/) || ['', '1'])[1]);
                    count += n;
                } else {
                    const m = b.match(/\+?(\d+d\d+)/i);
                    if (m) literalExtra.push(m[1]);
                }
            }
            let result = count + dieType + modifier;
            if (literalExtra.length > 0) result += '+' + literalExtra.join('+');
            return result;
        },
        // Magic: abilities of magic ranks (Elementalismo, Arcana, Ocultismo, Religión),
        // learned spells and anything tagged Magia — even when the damage is physical
        // (Pedrada, Espinas de Madera, Ferrokinesia…)
        isMagicAbility(obj) {
            if (obj.spell_stat) return true;
            if (/(^|,)\s*magia\s*(,|$)/i.test(String(obj.tags || ''))) return true;
            const rk = obj.skill && this.ranks[obj.skill];
            return !!rk && ['elementalismo', 'arcana', 'ocultismo', 'religion'].includes(this.categoryKey(rk.category));
        },
        // Tags used to match combat states: a magic ability counts as Magia and never as
        // Físico, so Mente Desencadenada boosts it and Ira does not
        boostTags(obj) {
            let tags = String(obj.tags || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
            if (this.isMagicAbility(obj)) tags = tags.filter(t => t !== 'físico' && t !== 'fisico').concat(['magia']);
            return tags;
        },
        getDamageBoosts(obj) {
            const tags = this.boostTags(obj);
            if (obj.damage_type) tags.push(obj.damage_type.toLowerCase());
            const hasRankSkill = !!(obj.skill && obj.skill in this.ranks);
            const hasDamageField = !!obj.damage;
            // If the ability has an explicit damage field, always check for boosts;
            // otherwise only apply to attack/improvement abilities and weapon abilities
            if (!hasDamageField && hasRankSkill && !tags.includes('ataque') && !tags.includes('mejora')) return [];
            const boosts = [];
            const firearm = tags.includes('arma de fuego');
            for (const ab of this.toggleableAbilities) {
                if (!this.isToggleActive(ab.toggle.label)) continue;
                if (firearm && this.firearmIgnores(ab)) continue;
                const t = ab.toggle;
                if (!t.damage) continue;
                let applies = false;
                // "Daño aplica a": explicit targets for the extra damage (+ = AND, list = OR)
                if (t.damage_tags && t.damage_tags.length) {
                    for (const group of t.damage_tags) {
                        const required = group.split('+').map(s => s.trim().toLowerCase());
                        if (required.every(r => tags.includes(r))) { applies = true; break; }
                    }
                    if (applies) boosts.push(this.damageBoostOf(ab));
                    continue;
                }
                if (t.adv) {
                    for (const adv of t.adv) {
                        if (tags.includes(adv.toLowerCase())) { applies = true; break; }
                    }
                }
                if (!applies && t.adv_tags) {
                    for (const group of t.adv_tags) {
                        const required = group.split('+').map(s => s.trim().toLowerCase());
                        if (required.every(r => tags.includes(r))) { applies = true; break; }
                    }
                }
                if (!applies && hasRankSkill) {
                    const mainStatKey = this.getMainStat(this.ranks[obj.skill].stat);
                    if (t.adv) {
                        if      (t.adv.includes('Físico')   && ['str', 'dex', 'con'].includes(mainStatKey)) applies = true;
                        else if (t.adv.includes('Voluntad') && ['con', 'cha'].includes(mainStatKey))        applies = true;
                        else if (t.adv.includes('Mental')   && ['itl', 'wis'].includes(mainStatKey))        applies = true;
                    }
                }
                if (applies) boosts.push(this.damageBoostOf(ab));
            }
            // "+1 dado de daño a ataques de tipo X" (passive, or a combat state while active)
            for (const { o } of this.boostSources) {
                if (!o.dice_up || !o.dice_up.length) continue;
                if (o.dice_up.some(group => this.tagGroupMatches(tags, group)))
                    boosts.push({ dice: '+1 dado', type: null });
            }
            return boosts;
        },
        // "Fuego" / "Naturales" / "Fuego+Mágico" against an attack's tags + damage type,
        // ignoring accents, case and plural (Naturales = Natural)
        tagGroupMatches(tags, group) {
            const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .toLowerCase().trim().replace(/(es|s)$/, '');
            const have = new Set(tags.map(norm));
            return String(group).split('+').map(norm).filter(Boolean).every(t => have.has(t));
        },
        // A toggle's extra damage: { dice: "+1d6" | "+1 dado", type: "Radiante" | null }
        // type "PATRÓN" uses the higher entity's damage type (Hechizos tab)
        damageBoostOf(ab) {
            const t = ab.toggle;
            const dice = this.resolveDiceFormula(t.damage, this.getRank(ab.skill) || ab.rank);
            let type = (t.damage_type || '').trim() || null;
            if (type && /^patr[oó]n$/i.test(type)) type = this.patron.damage_type || 'del patrón';
            return { dice, type };
        },
        // " + 1d6 daño Radiante" for typed boosts (kept apart from the base dice)
        typedDamageText(boosts) {
            return boosts.filter(b => b.type)
                .map(b => ` + ${String(b.dice).replace(/^\+\s*/, '')} daño ${b.type}`).join('');
        },
        // Resolves rank formulas written in ability text with the character's rank:
        // "Rango + 2", "tu Rango x 3", "(Rango + 1)", "Rango / 2" → the number
        // (division rounds down). The formula is kept as a tooltip.
        resolveRankText(str, rk) {
            if (!str || !rk) return str;
            const calc = (op, n) => {
                n = parseInt(n, 10);
                switch (op) {
                    case '+': return rk + n;
                    case '-': case '−': return rk - n;
                    case '/': return Math.floor(rk / n);
                    default: return rk * n;   // x × *
                }
            };
            return str.replace(/\(\s*(?:tu\s+)?rango\s*([+\-−x×*\/])\s*(\d+)\s*\)|(?:\btu\s+)?\brango\s*([+\-−x×*\/])\s*(\d+)\b/gi,
                (m, op1, n1, op2, n2) => {
                    const v = calc(op1 || op2, n1 || n2);
                    // Normalised ("Rango + 1") so replaceTag's RANGO/arithmetic pass leaves it alone
                    const formula = `Rango ${op1 || op2} ${n1 || n2}`;
                    return `<span class="sb-calc" title="${formula}">${v}</span>`;
                });
        },
        // forced: when given (learned spells), every stat name in a formula takes this value
        resolveStatTokens(str, forced) {
            if (!str) return str;
            const fs = this.finalStats;
            const statMap = {
                'FUE': fs.str.value, 'DES': fs.dex.value, 'CON': fs.con.value,
                'INT': fs.itl.value, 'SAB': fs.wis.value, 'CAR': fs.cha.value
            };
            // Only inside formulas ("1d6 + CAR", "INT/SAB + Rango"); plain mentions such as
            // "usan INT y chi" or "tiro de salvación de CON" keep the stat name.
            // STAT1/STAT2 alternatives take the higher value.
            const T = '(FUE|DES|CON|INT|SAB|CAR)';
            const re = new RegExp(`(?<=[+\\-]\\s*)${T}(?:\\/${T})?\\b|\\b${T}(?:\\/${T})?(?=\\s*[+\\-]\\s*[\\dRr(])`, 'g');
            return str.replace(re, (m, a1, b1, a2, b2) => {
                if (forced !== undefined && forced !== null) return forced === '-' ? '-' : String(forced);
                const a = a1 || a2, b = b1 || b2;
                const va = statMap[a], vb = b ? statMap[b] : undefined;
                if (vb === undefined) return va === '-' ? '-' : String(va);
                if (va === '-' && vb === '-') return '-';
                if (va === '-') return String(vb);
                if (vb === '-') return String(va);
                return String(Math.max(va, vb));
            });
        },
        // Stat keys (str/dex/…) of an "adv_stats" list like ["FUE", "SAB"]
        statKeysOf(list) {
            return (list || []).map(s => STAT_ABBR[s] || s);
        },
        // Stat used by a weapon style's modifier
        weaponStatKeys(weapon) {
            return [this.bestWeaponStyle(this.weaponStyles(weapon), -99).statKey];
        },
        // Advantage dice for a roll. statKeys = stats in the roll's modifier (defaults to the
        // ability's rank stat); "Ventaja en tiros con la estadística" boosts match on them.
        abilityAdvantageCount(obj, statKeys) {
            const tags = this.boostTags(obj);
            if (!statKeys && obj.skill && obj.skill in this.ranks)
                statKeys = [this.getMainStat(this.ranks[obj.skill].stat)];
            statKeys = statKeys || [];
            const statHit = (list) => this.statKeysOf(list).some(k => statKeys.includes(k));
            let count = 0;
            // Always-on (and conditional) passive stat advantage
            for (const ab of this.activeAbilities)
                if (ab.adv_stats && statHit(ab.adv_stats)) count++;
            const firearm = tags.includes('arma de fuego');
            for (const ab of this.toggleableAbilities) {
                if (!this.isToggleActive(ab.toggle.label)) continue;
                if (firearm && this.firearmIgnores(ab)) continue;
                const t = ab.toggle;
                let grants = false;
                if (t.adv) {
                    for (const adv of t.adv) {
                        if (tags.includes(adv.toLowerCase())) { grants = true; break; }
                    }
                }
                if (!grants && t.adv_tags) {
                    for (const group of t.adv_tags) {
                        const required = group.split('+').map(s => s.trim().toLowerCase());
                        if (required.every(r => tags.includes(r))) { grants = true; break; }
                    }
                }
                if (!grants && t.adv_stats && statHit(t.adv_stats)) grants = true;
                if (t.adv_all) grants = true;   // "Ventaja en todos los tiros"
                if (!grants && obj.skill && obj.skill in this.ranks) {
                    const mk = this.getMainStat(this.ranks[obj.skill].stat);
                    const has = (types) => types.some(s =>
                        (t.adv && t.adv.includes(s)) || (t.saves && t.saves.includes(s)));
                    if      (['str','dex','con'].includes(mk) && has(['Físico']))            grants = true;
                    else if (['con','cha'].includes(mk)       && has(['Voluntad','Físico'])) grants = true;
                    else if (['itl','wis'].includes(mk)       && has(['Mental']))            grants = true;
                }
                if (grants) count++;
            }
            return Math.min(count, 4);
        },
        // Weapon roll from its tags (Pesada → FUE + Coloso, Duelo → best of FUE/DES + Duelista,
        // Ligera / A Distancia → DES + Asesino): { stat, modStr } incl. rank replacement and advantage
        weaponRoll(obj) {
            const tags = (obj.tags || '').toLowerCase();
            const strV = this.finalStats.str.value === '-' ? 0 : this.finalStats.str.value;
            const dexV = this.finalStats.dex.value === '-' ? 0 : this.finalStats.dex.value;
            const colosoRk   = this.getRank('estilo_coloso');
            const duelistaRk = this.getRank('estilo_duelista');
            const asesinоRk  = this.getRank('estilo_asesino');
            let stat, mod, statKey;
            if (obj.weapon_styles && obj.weapon_styles.length) {
                ({ stat, mod, statKey } = this.bestWeaponStyle(obj.weapon_styles, 0));
            } else if (tags.includes('pesada') || tags.includes('pesado')) {
                stat = strV; mod = strV + colosoRk; statKey = 'str';
            } else if (tags.includes('duelo')) {
                stat = Math.max(strV, dexV); mod = Math.max(strV, dexV) + duelistaRk; statKey = strV >= dexV ? 'str' : 'dex';
            } else if (tags.includes('ligera') || tags.includes('a distancia')) {
                stat = dexV; mod = dexV + asesinоRk; statKey = 'dex';
            } else {
                stat = Math.max(strV, dexV); mod = Math.max(strV, dexV); statKey = strV >= dexV ? 'str' : 'dex';
            }
            const armaRepl = this.isFirearm(obj) ? null : this.modReplacements['Arma'];
            if (armaRepl && armaRepl.value > mod) mod = armaRepl.value;
            const advCount = this.abilityAdvantageCount(obj, [statKey]);
            const advStr = advCount > 0 ? '+' + advCount + 'd6' : '';
            return { stat, modStr: (mod >= 0 ? '+' + mod : String(mod)) + advStr };
        },
        // Legacy weapon text templates: "+MOD para atacar, …, 1d8 + STAT daño Cortante."
        resolveWeaponDesc(obj) {
            const desc = obj.description || '';
            if (!desc.includes('MOD') && !desc.includes('STAT')) return desc;
            const { stat, modStr } = this.weaponRoll(obj);
            return desc
                .replace(/\+MOD\b/g, modStr)
                .replace(/\bSTAT\b/g, String(stat));
        },
    },
    computed: {
        characterSnapshot: function () {
            return JSON.stringify(this.characterData());
        },
        // Base "General" damage threshold = CON or 2, whichever is higher
        // (CAR for beings without CON, like the old PV rule)
        baseUmbral: function () {
            const fs = this.finalStats;
            const v = fs.con.value !== '-' ? fs.con.value : fs.cha.value;
            return v === '-' ? 2 : Math.max(2, v);
        },
        // Tier (1-7) from the level; drives stat limit (3 + Tier) and talent limit (Tier + 1)
        tier: function () {
            return tierForLevel(parseInt(this.level, 10) || 1);
        },
        // Impactos: every character starts with 6, plus passive/toggle bonuses
        hits: function () {
            return BASE_HITS + this.sumAllKeys('hits', this.activeAbilities) + this.toggleBuffs.hits;
        },
        // Umbrales de Daño: "General" applies to all damage; each other category
        // (Físico, Fuego, Magia…) stacks on top of General.
        // Returns [{ value, categories: [..] }] sorted ascending, General first.
        umbrales: function () {
            const bonus = {};
            const add = (list, owner) => {
                for (const u of (list || [])) {
                    const val = this.evalRankValue(u.value, owner);
                    if (isNaN(val)) continue;
                    for (const cat of String(u.categories || 'General').split(',').map(c => c.trim()).filter(Boolean))
                        bonus[cat] = (bonus[cat] || 0) + val;
                }
            };
            // Armor (legacy saved characters may still carry "def" → Físico)
            const armor = this.itemUsable('armor', this.equipment.armor) ? this.equipment.armor || {} : {};
            if (armor.umbrales) add(armor.umbrales);
            else if (armor.def != null) add([{ value: armor.def, categories: 'Físico' }]);
            for (const { o, owner } of this.boostSources) add(o.umbrales, owner);

            const general = this.baseUmbral + (bonus['General'] || 0);
            const byValue = {};
            for (const cat in bonus) {
                if (cat === 'General') continue;
                const v = general + bonus[cat];
                if (v === general) continue;
                (byValue[v] || (byValue[v] = [])).push(cat);
            }
            return [{ value: general, categories: ['General'] }].concat(
                Object.keys(byValue).map(Number).sort((a, b) => a - b)
                    .map(v => ({ value: v, categories: byValue[v] })));
        },
        umbralString: function () {
            return this.umbrales.map(u => `${u.value} (${u.categories.join(', ')})`).join(' | ');
        },
        initiative: function () {
            const dex = this.finalStats.dex.value === '-' ? 0 : this.finalStats.dex.value;
            const v = dex + this.getRank('reflejos');
            const adv = this.abilityAdvantageCount({ tags: 'Iniciativa' }, ['dex']);
            return (v >= 0 ? '+' + v : String(v)) + (adv > 0 ? '+' + adv + 'd6' : '');
        },
        san: function () {
            if (this.finalStats.itl.value == "-")
                return "-";
            return (2 + this.level / 1 + this.finalStats.itl.value);
        },
        talstring: function () {
            return this.talentRolls(true);
        },
        // Every talent, trained or not (1d20 + stat + level): the Mesa and the Tablero roll them
        allTalentString: function () {
            return this.talentRolls(false);
        },
        rkpoints: function () {
            rkSum = 0;
            for (let key in this.myranks) {
                rkSum += this.myranks[key].rank;
            }
            for (let key in this.myarch) {
                rkSum += this.myarch[key].rank * 2;
            }
            // one Rango per level, plus the race's (Humano: +1)
            return (parseInt(this.level) + this.raceBonus('ranks') - rkSum);
        },
        arcString: function () {
            let res = [];
            for (let key in this.myarch) {
                if (this.myarch[key].rank != 0)
                    res.push(this.myarch[key].name + " " + this.romanNum(this.myarch[key].rank));
            }
            return res.join(", ");
        },
        rkString: function () {
            let res = [];
            for (let key in this.myranks) {
                if (this.myranks[key].rank != 0)
                    res.push(this.myranks[key].name + " " + this.romanNum(this.myranks[key].rank));
            }
            return res.join(", ");
        },
        resistances: function () {
            let rsobj = { vulnerabilities: [], resistances: [], supresist: [], immunities: [] };

            for (let i in this.activeAbilities) {
                let ab = this.activeAbilities[i];
                if ("resistances" in ab) {
                    for (let j in ab.resistances) {
                        let rs = ab.resistances[j];
                        if (rsobj.resistances.includes(rs)) {
                            rsobj.resistances.splice(rsobj.resistances.indexOf(rs), 1);
                            rsobj.supresist.push(rs);
                        }
                        else if (rsobj.supresist.includes(rs)) {
                            rsobj.supresist.splice(rsobj.supresist.indexOf(rs), 1);
                            rsobj.immunities.push(rs);
                        }
                        else if (rsobj.vulnerabilities.includes(rs)) {
                            rsobj.vulnerabilities.splice(rsobj.supresist.indexOf(rs), 1);
                        }
                        else if (!rsobj.immunities.includes(rs)) {
                            rsobj.resistances.push(rs);
                        }
                    }
                }
                if ("vulnerabilities" in ab) {
                    for (let j in ab.vulnerabilities) {
                        let rs = ab.vulnerabilities[j];
                        if (rsobj.immunities.includes(rs)) {
                            rsobj.immunities.splice(rsobj.immunities.indexOf(rs), 1);
                            rsobj.supresist.push(rs);
                        }
                        else if (rsobj.supresist.includes(rs)) {
                            rsobj.supresist.splice(rsobj.supresist.indexOf(rs), 1);
                            rsobj.resistances.push(rs);
                        }
                        else if (rsobj.resistances.includes(rs)) {
                            rsobj.resistances.splice(rsobj.resistances.indexOf(rs), 1);
                        }
                        else if (!rsobj.vulnerabilities.includes(rs)) {
                            rsobj.vulnerabilities.push(rs);
                        }
                    }
                }
                if ("immunities" in ab) {
                    for (let j in ab.immunities) {
                        let rs = ab.immunities[j];
                        if (rsobj.resistances.includes(rs)) {
                            rsobj.resistances.splice(rsobj.resistances.indexOf(rs), 1);
                            rsobj.immunities.push(rs);
                        }
                        else if (rsobj.supresist.includes(rs)) {
                            rsobj.supresist.splice(rsobj.supresist.indexOf(rs), 1);
                            rsobj.immunities.push(rs);
                        }
                        else if (rsobj.vulnerabilities.includes(rs)) {
                            rsobj.vulnerabilities.splice(rsobj.vulnerabilities.indexOf(rs), 1);
                            rsobj.supresist.push(rs);
                        }
                        else if (!rsobj.immunities.includes(rs)) {
                            rsobj.immunities.push(rs);
                        }
                    }
                }
                if ("supresist" in ab) {
                    for (let j in ab.vulnerabilities) {
                        let rs = ab.resistances[j];
                        if (rsobj.resistances.includes(rs)) {
                            rsobj.resistances.splice(rsobj.resistances.indexOf(rs), 1);
                            rsobj.immunities.push(rs);
                        }
                        else if (rsobj.supresist.includes(rs)) {
                            rsobj.supresist.splice(rsobj.supresist.indexOf(rs), 1);
                            rsobj.immunities.push(rs);
                        }
                        else if (rsobj.vulnerabilities.includes(rs)) {
                            rsobj.vulnerabilities.splice(rsobj.vulnerabilities.indexOf(rs), 1);
                            rsobj.resistances.push(rs);
                        }
                        else if (!rsobj.immunities.includes(rs)) {
                            rsobj.supresist.push(rs);
                        }
                    }
                }
            }
            for (const rs of this.toggleBuffs.resistances) {
                if (!rsobj.immunities.includes(rs) && !rsobj.supresist.includes(rs) && !rsobj.resistances.includes(rs))
                    rsobj.resistances.push(rs);
            }
            for (const rs of this.toggleBuffs.immunities) {
                if (!rsobj.immunities.includes(rs)) {
                    const rIdx = rsobj.resistances.indexOf(rs);
                    if (rIdx >= 0) rsobj.resistances.splice(rIdx, 1);
                    const sIdx = rsobj.supresist.indexOf(rs);
                    if (sIdx >= 0) rsobj.supresist.splice(sIdx, 1);
                    rsobj.immunities.push(rs);
                }
            }
            return {
                vulnerabilities: rsobj.vulnerabilities.join(", "),
                resistances: rsobj.resistances.join(", "),
                supresist: rsobj.supresist.join(", "),
                immunities: rsobj.immunities.join(", ")
            };
        },
        myatb: function () {
            let res = { passive: [], actions: [], reactions: [] };
            let abSwitch = (ability) => {
                switch (ability.type) {
                    case "Pasiva":
                        if (!res.passive.includes(ability))
                            res.passive.push(ability);
                        break;
                    case "Accion":
                        if (!res.actions.includes(ability))
                            res.actions.push(ability);
                        break;
                    case "Reaccion":
                        if (!res.reactions.includes(ability))
                            res.reactions.push(ability);
                        break;
                }
            };
            //Add equipment abilities
            for (let key in this.equipment) {
                let slot = this.equipment[key];
                if (key != 'bag' && 'eqab' in slot) {
                    if (!this.itemUsable(this.slotCat(key), slot)) continue;   // (requirements not met)
                    let atlist = slot.eqab.split(",");
                    for (let i in atlist) {
                        let eid = atlist[i].trim();
                        if (eid in this.eqAtb) {
                            let atb = { ...this.eqAtb[eid] };
                            if (atb.skill)
                                atb["rank"] = this.getRank(atb.skill);
                            if (key === 'mainHand' || key === 'secondHand') {
                                atb.weapon_styles = this.weaponStyles(slot);
                                atb.weapon_reload = this.weaponReload(slot);
                                // Mejoras: bigger dice (Material Superior), extra damage of a type
                                // equal to the base dice (Ígnea, Gélida…)
                                const ups = this.itemUpgrades(key);
                                if (atb.damage && ups.length) {
                                    const base = atb.damage;
                                    const steps = ups.reduce((n, u) => n + (Number(u.dice_steps) || 0), 0);
                                    if (steps) atb.damage = this.stepDice(base, steps);
                                    const extra = ups.filter(u => u.extra_damage_type).map(u => `${base} daño ${u.extra_damage_type}`);
                                    if (extra.length) atb.extra_damage = extra;
                                }
                            }
                            abSwitch(atb);
                        }
                    }
                    const up = this.upgradesAbility(key);
                    if (up) abSwitch(up);
                }
                else if (key == 'bag') {
                    for (let i in slot) {
                        const bagItem = slot[i];
                        if (!bagItem || !bagItem.eqab || !this.itemUsable('bag', bagItem)) continue;
                        // An item may grant several abilities ("a,b"), like the other slots
                        for (const eid of String(bagItem.eqab).split(',').map(x => x.trim())) {
                            if (eid in this.eqAtb) abSwitch({ ...this.eqAtb[eid] });
                        }
                    }
                }
            }
            //Add racial abilities
            if ("abilities" in this.race) {
                for (let i in this.race.abilities) {
                    let atb = this.race.abilities[i];
                    if ("type" in atb)
                        abSwitch(atb);
                }
            }
            //Add learned spells: cast with the granting rank (its stat and level)
            for (const g of this.spellGrants) {
                const picks = (this.spellPicks[g.key] || []).slice(0, g.count);
                for (const sid of picks) {
                    if (!sid || !(sid in this.attributes) || !g.optionIds.includes(sid)) continue;
                    const sp = this.attributes[sid];
                    const from = this.ranks[sp.skill] ? this.ranks[sp.skill].name : '';
                    if (g.equipment) {   // an Infundida item's: cast with its modifier (or the character's own, if higher)
                        const own = this.getRank(sp.skill);
                        abSwitch({ ...sp, rank: Math.max(own, sp.rank || 1), own_rank: own, mod_floor: g.mod, spell_from: from,
                            spell_stat: this.ranks[sp.skill] ? this.ranks[sp.skill].stat : null,
                            tags: [`Hechizo (${g.abilityName})`, sp.tags].filter(Boolean).join(', ') });
                        continue;
                    }
                    const atb = { ...sp, skill: g.ownerSkill, rank: this.getRank(g.ownerSkill), spell_from: from,
                        spell_stat: this.ranks[g.ownerSkill] ? this.ranks[g.ownerSkill].stat : null };
                    atb.tags = [g.choice ? `Elegida (${g.abilityName})` : `Hechizo (${from})`, sp.tags].filter(Boolean).join(', ');
                    abSwitch(atb);
                }
            }
            //Add rank abilities
            for (let key in this.myranks) {
                if (this.myranks[key].rank != 0) {
                    // Prefer the current rank data over the copy stored in a saved character
                    const fresh = this.ranks[this.myranks[key].id];
                    let atlist = ((fresh && fresh.attributes) || this.myranks[key].attributes || '').split(",");
                    for (let i in atlist) {
                        let eid = atlist[i].trim();
                        if (eid in this.attributes && this.attributes[eid].rank <= this.myranks[key].rank) {
                            let atb = { ...this.attributes[eid] };
                            atb.rank = this.getRank(atb.skill);
                            abSwitch(atb);
                        }
                    }
                }
            }
            //Add archetype abilities
            for (let key in this.myarch) {
                let arc = this.myarch[key];
                let i = arc.rank;
                if ("enchancements" in arc) {
                    let enArr = arc["enchancements"];
                    while (i > 0) {
                        let pos = arc.rank - i;
                        let enh = enArr[pos];
                        if (enh.attributes) {
                            for (let j in enh.attributes) {
                                let eid = enh.attributes[j].trim();
                                if (eid in this.attributes) {
                                    let atb = { ...this.attributes[eid] };
                                    atb.rank = (arc.rank + 1);
                                    abSwitch(this.updateCostAndUses(atb));
                                }
                            }
                        }
                        if (enh.abilities) {
                            for (let j in enh.abilities) {
                                let ab = enh.abilities[j];
                                ab["rank"] = (arc.rank + 1);
                                abSwitch(ab);
                            }
                        }
                        i--;
                    }
                }
            }
            return res;
        },
        reserves: function () {
            let chiRes = 0;
            for (let i in this.myranks) {
                rk = this.myranks[i];
                chiRes += rk.rank * 2;
            }
            chiRes += this.sumAllKeys('chi', this.activeAbilities);
            chiRes += this.raceBonus('chi');   // a race's extra Chi
            return { chi: chiRes };
        },
        savingThrows: function() {
            const fs = this.finalStats;
            const sum = (a, b) => (a === '-' || b === '-') ? '-' : a + b;
            const fmt = v => v === '-' ? '-' : (v >= 0 ? '+' + v : String(v));
            const countSave = (saveType) => {
                let n = 0;
                // Passive "Ventaja en tiros de salvación" (always on)
                // Stats in each save's modifier, for "Ventaja en tiros con la estadística"
                const saveStats = { 'Físico': ['str', 'dex'], 'Voluntad': ['con', 'cha'], 'Mental': ['itl', 'wis'] }[saveType];
                const statHit = (list) => this.statKeysOf(list).some(k => saveStats.includes(k));
                for (const ab of this.activeAbilities)
                    if ((ab.saves && ab.saves.includes(saveType)) || (ab.adv_stats && statHit(ab.adv_stats))) n++;
                for (const ab of this.toggleableAbilities) {
                    if (!this.isToggleActive(ab.toggle.label)) continue;
                    const t = ab.toggle;
                    let grants = (t.adv && t.adv.includes(saveType)) || (t.saves && t.saves.includes(saveType))
                        || !!(t.adv_stats && statHit(t.adv_stats)) || !!t.adv_all;
                    if (!grants && saveType === 'Voluntad')
                        grants = (t.adv && t.adv.includes('Físico')) || (t.saves && t.saves.includes('Físico'));
                    if (!grants && (saveType === 'Voluntad' || saveType === 'Mental'))
                        grants = !!(t.resistances && t.resistances.some(r => ['Miedo', 'Mental'].includes(r)));
                    if (grants) n++;
                }
                return Math.min(n, 4);
            };
            const advStr = (base, count) => (count > 0 && base !== '-') ? base + '+' + count + 'd6' : base;
            // "Usar el modificador de este rango": take the rank's modifier when it is higher
            const best = (target, base) => {
                const r = this.modReplacements[target];
                return r && (base === '-' || r.value > base) ? r.value : base;
            };
            return {
                fisico:   advStr(fmt(best('Físico',   sum(fs.str.value, fs.dex.value))), countSave('Físico')),
                voluntad: advStr(fmt(best('Voluntad', sum(fs.con.value, fs.cha.value))), countSave('Voluntad')),
                mental:   advStr(fmt(best('Mental',   sum(fs.itl.value, fs.wis.value))), countSave('Mental')),
            };
        },
        // Which rank replaced each save's modifier, e.g. { mental: 'Presencia' }
        saveSources: function () {
            const fs = this.finalStats;
            const sum = (a, b) => (a === '-' || b === '-') ? '-' : a + b;
            const src = (target, base) => {
                const r = this.modReplacements[target];
                return r && (base === '-' || r.value > base) ? r.source : '';
            };
            return {
                fisico:   src('Físico',   sum(fs.str.value, fs.dex.value)),
                voluntad: src('Voluntad', sum(fs.con.value, fs.cha.value)),
                mental:   src('Mental',   sum(fs.itl.value, fs.wis.value)),
            };
        },
        // The stats before combat states and armor penalty: what item requirements look at
        // (finalStats depends on the abilities, and those on the requirements)
        baseStats: function () {
            let statsRes = {
                str: { name: "FUE", value: this.stats.str.value },
                dex: { name: "DES", value: this.stats.dex.value },
                con: { name: "CON", value: this.stats.con.value },
                itl: { name: "INT", value: this.stats.itl.value },
                wis: { name: "SAB", value: this.stats.wis.value },
                cha: { name: "CAR", value: this.stats.cha.value }
            };
            let bst, rk;
            if (this.race.stats) {
                for (let j in this.race.stats) {
                    bst = this.race.stats[j];
                    if (!(bst.stat in statsRes)) continue;
                    if (bst.boost != null && statsRes[bst.stat].value != "-")
                        statsRes[bst.stat].value += bst.boost;
                    else
                        statsRes[bst.stat].value = "-";
                }
            }
            const fullArr = this.myranks.concat(this.myarch);
            for (let i in fullArr) {
                rk = fullArr[i];
                for (let j in rk.stats) {
                    bst = rk.stats[j];
                    if (!(bst.stat in statsRes)) continue;
                    if (bst.boost != null && statsRes[bst.stat].value != "-" && bst.rank <= rk.rank)
                        statsRes[bst.stat].value += bst.boost;
                    else if (bst.boost == null)
                        statsRes[bst.stat].value = "-";
                }
            }
            return statsRes;
        },
        finalStats: function () {
            const statsRes = {};
            for (const k in this.baseStats) statsRes[k] = { ...this.baseStats[k] };
            if ('penalty' in this.equipment.armor && -statsRes.str.value > this.equipment.armor.penalty)
                statsRes.dex.value += this.equipment.armor.penalty;
            const tb = this.toggleBuffs;
            if (tb.stat_min !== null) {
                for (const stat of tb.stat_min_list) {
                    if (stat in statsRes && statsRes[stat].value !== '-' && statsRes[stat].value < tb.stat_min)
                        statsRes[stat].value = tb.stat_min;
                }
            }
            return statsRes;
        },
        actions: function () {
            return 3 + this.sumAllKeys('actions', this.myatb.passive);
        },
        // 2 reactions per round (manual_core § Reacciones), plus passive bonuses
        reactionCount: function () {
            return 2 + this.sumAllKeys('reactions', this.myatb.passive);
        },
        arclevels: function () {
            return this.sumAllKeys('rank', this.myarch);
        },
        defenseReactions: function () {
            const fs = this.finalStats;
            const dexV = fs.dex.value === '-' ? 0 : fs.dex.value;
            const reflejosRank = this.getRank('reflejos');
            const fmtMod = (num, adv) => {
                const base = num >= 0 ? '+' + num : String(num);
                return adv > 0 ? base + '+' + adv + 'd6' : base;
            };
            const lines = [];

            // Esquiva — always present
            const esquivaRepl = this.modReplacements['Esquiva'];
            const esquivaMod = Math.max(dexV + reflejosRank, esquivaRepl ? esquivaRepl.value : -Infinity);
            const esquivaAdv = this.abilityAdvantageCount({ tags: 'Reflejos, Defensiva' }, ['dex']);
            lines.push(`<b>Esquiva</b> (Reflejos, Defensiva): ${fmtMod(esquivaMod, esquivaAdv)} para defenderse`);

            // Rank defensive rolls (Parada mágica…) — one per rank with "parry"
            const seenParry = new Set();
            for (const key in this.myranks) {
                const rk = this.myranks[key];
                if (rk.rank <= 0) continue;
                const rd = this.ranks[rk.id];
                if (!rd || !rd.parry_tag || seenParry.has(rd.parry_tag)) continue;
                seenParry.add(rd.parry_tag);
                const mainStatKey = this.getMainStat(rd.stat);
                const statVal = fs[mainStatKey] ? fs[mainStatKey].value : '-';
                const mod = statVal === '-' ? null : statVal + rk.rank;
                const parryAdv = this.abilityAdvantageCount({ tags: rd.parry_tag + ', Defensiva' }, [mainStatKey]);
                const modStr = mod === null ? '-' : fmtMod(mod, parryAdv);
                const vs = rd.parry_against ? ` contra ${rd.parry_against}` : '';
                lines.push(`<b>${rd.parry_name || 'Parada mágica'}</b> (${rd.parry_tag}, Defensiva): ${modStr} para defenderse${vs}`);
            }

            // Parada — a single line: the best weapon in hand. An item with its own
            // Parada ability (Parada con Escudo) shows that one instead of a generic copy.
            const styleName = { coloso: 'Coloso', duelo: 'Duelo', asesino: 'Asesino' };
            const ownParry = (weapon) => String(weapon.eqab || '').split(',').map(x => x.trim()).some(id => {
                const ab = this.eqAtb && this.eqAtb[id];
                return ab && /parada/i.test(ab.name || '') && /defensiv/i.test(ab.tags || '');
            });
            let bestParry = null;
            let ownBest = -Infinity;  // best item Parada ability (already listed among the reactions)
            for (const weapon of [this.equipment.mainHand, this.equipment.secondHand]) {
                const styles = this.weaponStyles(weapon);
                if (styles.length && ownParry(weapon))
                    ownBest = Math.max(ownBest, this.bestWeaponStyle(styles, -99).mod);
            }
            for (const weapon of [this.equipment.mainHand, this.equipment.secondHand]) {
                const styles = this.weaponStyles(weapon);
                if (!styles.length || ownParry(weapon)) continue;
                let mod = parseInt(this.weaponMod(weapon), 10);
                if (isNaN(mod)) continue;
                const paradaRepl = this.modReplacements['Parada'];
                if (paradaRepl && paradaRepl.value > mod) mod = paradaRepl.value;
                const best = this.bestWeaponStyle(styles, -99);
                const tag = styleName[best.style] || best.style;
                const adv = this.abilityAdvantageCount({ tags: tag + ', Defensiva' }, [best.statKey]);
                if (!bestParry || mod > bestParry.mod || (mod === bestParry.mod && adv > bestParry.adv))
                    bestParry = { mod, adv, tag };
            }
            if (bestParry && bestParry.mod > ownBest)
                lines.push(`<b>Parada</b> (${bestParry.tag}, Defensiva): ${fmtMod(bestParry.mod, bestParry.adv)} para defenderse`);

            return lines.join('<br><br>');
        },
        // "Media, Gran Hacha, Batería de Chi" — equipped item names in slot order
        equipmentString: function () {
            const eq = this.equipment || {};
            const unmet = (cat, it) => { const d = this.itemDef(cat, it); const u = d ? this.unmetRequirements(d) : []; return u.length ? ` [requiere ${u.join(', ')}: sin efecto]` : ''; };
            const named = (slot) => {
                const it = eq[slot], name = it && it.name && it.name.trim();
                const ups = name ? this.itemUpgrades(slot).map(u => u.name) : [];
                return name ? (ups.length ? `${name} (${ups.join(', ')})` : name) + unmet(this.slotCat(slot), it) : name;
            };
            return [named('armor'), named('mainHand'), named('secondHand'), named('head'), ...(eq.bag || []).map(it => it && it.name && it.name.trim() ? it.name.trim() + unmet('bag', it) : '')]
                .filter(Boolean)
                .join(', ');
        },
        weaponString: function () {
            const atkAdvFor = (w) => this.toggleableAbilities.some(ab => this.isToggleActive(ab.toggle.label)
                && (ab.toggle.adv || []).includes('Ataque') && !(this.itemIsFirearm(w) && this.firearmIgnores(ab)));
            const slots = [
                { label: 'MP', weapon: this.equipment.mainHand },
                { label: 'MS', weapon: this.equipment.secondHand }
            ];
            const styleLabel = { coloso: 'Coloso', duelo: 'Duelista', asesino: 'Asesino' };
            return slots
                .filter(s => s.weapon && s.weapon.name)
                .map(s => {
                    const mod = this.weaponMod(s.weapon);
                    const modStr = mod ? (atkAdvFor(s.weapon) ? mod + '+1d6' : mod) : null;
                    const styles = this.weaponStyles(s.weapon);
                    const style = styles.length ? styleLabel[this.bestWeaponStyle(styles, -99).style] : null;
                    const suffix = [modStr, style ? `(${style})` : null].filter(Boolean).join(' ');
                    return suffix ? `${s.weapon.name} ${suffix}` : s.weapon.name;
                })
                .join(', ');
        },
        // Spells the character may learn, from "spell_grants" on owned rank abilities:
        // [{ key, abilityName, ownerSkill, rankName, abilityRank, count, spellRank,
        //    usesPatron, sourceText, groups: [{label, options:[{id,name,rank,type}]}], optionIds, optionCount,
        //    choice, label, missing }]
        // A grant with "options" (ability ids, any type or rank) is a choice among exactly those
        // abilities instead (e.g. Vínculo Elemental: one elemental passive); "label" names the choice.
        spellGrants: function () {
            const res = [];
            const seen = new Set();
            for (const mr of this.myranks) {
                if (!mr || !mr.id || !mr.rank || !(mr.id in this.ranks)) continue;
                const rd = this.ranks[mr.id];
                const level = this.getRank(mr.id);
                for (const id of (rd.attributes || '').split(',').map(x => x.trim()).filter(Boolean)) {
                    const ab = this.attributes[id];
                    if (!ab || !ab.spell_grants || ab.rank > level || seen.has(id)) continue;
                    seen.add(id);
                    const owner = { ...ab, rank: level };
                    ab.spell_grants.forEach((g, i) => {
                        if (g.from_rank && level < g.from_rank) return;
                        const count = Math.max(0, Math.floor(this.evalRankValue(g.count != null ? g.count : 1, owner)) || 0);
                        if (!count) return;
                        const choice = Array.isArray(g.options) && g.options.length > 0;
                        const sources = choice ? [] : g.sources && g.sources.length ? g.sources : ['patron'];
                        const spellRank = g.spell_rank || 1;
                        const srcRanks = this.spellSourceRanks(sources);
                        const groups = {};
                        const optionIds = [];
                        const add = (aid, a) => {
                            const label = this.ranks[a.skill] ? this.ranks[a.skill].name : a.skill;
                            (groups[label] || (groups[label] = [])).push({ id: aid, name: a.name, rank: a.rank, type: a.type });
                            optionIds.push(aid);
                        };
                        if (choice) {
                            for (const aid of g.options) if (aid in this.attributes) add(aid, this.attributes[aid]);
                        } else {
                            for (const aid in this.attributes) {
                                const a = this.attributes[aid];
                                if (!srcRanks.includes(a.skill) || a.rank > spellRank || a.type === 'Pasiva') continue;
                                add(aid, a);
                            }
                        }
                        res.push({
                            key: `${id}#${i}`,
                            abilityName: ab.name,
                            ownerSkill: ab.skill,
                            rankName: rd.name,
                            abilityRank: ab.rank,
                            count, spellRank,
                            choice,
                            label: g.label || '',
                            missing: choice ? g.options.filter(aid => !(aid in this.attributes)) : [],
                            usesPatron: sources.includes('patron'),
                            sourceText: sources.map(src => src === 'patron' ? 'dominios de tu entidad'
                                : src.startsWith('cat:') ? src.slice(4)
                                : src.startsWith('rank:') ? (this.ranks[src.slice(5)] ? this.ranks[src.slice(5)].name : src.slice(5))
                                : src).join(', '),
                            groups: Object.keys(groups).sort().map(label => ({
                                label,
                                options: groups[label].sort((x, y) => x.rank - y.rank || x.name.localeCompare(y.name)),
                            })),
                            optionIds,
                            optionCount: optionIds.length,
                        });
                    });
                }
            }
            // Spells from equipment: an item's own (a Grimorio…) and its Infundida mejoras, of a rank
            // or less, from some magic or all; cast with the item's modifier unless the character's is higher
            const eq = this.equipment || {};
            const givers = [];
            for (const slot of ['armor', 'mainHand', 'secondHand', 'head']) {
                const it = eq[slot], cat = this.slotCat(slot), def = this.itemDef(cat, it);
                if (def && def.spells && this.itemUsable(cat, it)) givers.push({ key: `eq:${slot}:item`, name: it.name, spells: def.spells, sub: 'Objeto' });
                for (const u of this.itemUpgrades(slot)) if (u.spells) givers.push({ key: `eq:${slot}:${u.id}`, name: `${it.name} · ${u.name}`, spells: u.spells, sub: 'Mejora de equipo' });
            }
            (eq.bag || []).forEach((it, i) => {
                const def = this.itemDef('bag', it);
                if (def && def.spells && this.itemUsable('bag', it)) givers.push({ key: `eq:bag${i}:item`, name: it.name, spells: def.spells, sub: 'Objeto (bolsa)' });
            });
            {
                for (const gv of givers) {
                    const sp = gv.spells;
                    if (!sp || !(Number(sp.count) > 0)) continue;
                    const sources = sp.sources && sp.sources.length ? sp.sources : ['cat:Arcana', 'cat:Elementalismo', 'cat:Ocultismo', 'cat:Religión'];
                    const srcRanks = this.spellSourceRanks(sources);
                    const groups = {}, optionIds = [];
                    for (const aid in this.attributes) {
                        const a = this.attributes[aid];
                        if (!srcRanks.includes(a.skill) || a.rank > (Number(sp.tier) || 1) || a.type === 'Pasiva') continue;
                        const label = this.ranks[a.skill] ? this.ranks[a.skill].name : a.skill;
                        (groups[label] || (groups[label] = [])).push({ id: aid, name: a.name, rank: a.rank, type: a.type });
                        optionIds.push(aid);
                    }
                    res.push({
                        key: gv.key, equipment: true, subtitle: gv.sub,
                        abilityName: gv.name, rankName: 'Equipo', abilityRank: null,
                        count: Number(sp.count), spellRank: Number(sp.tier) || 1, mod: Number(sp.mod) || 0, choice: false, label: '',
                        missing: [], usesPatron: false,
                        sourceText: sources.map(src => src.startsWith('cat:') ? src.slice(4) : src.startsWith('rank:') ? (this.ranks[src.slice(5)] ? this.ranks[src.slice(5)].name : src.slice(5)) : src).join(', '),
                        modText: `se lanzan con modificador +${Number(sp.mod) || 0} (o el tuyo, si es mayor)`,
                        groups: Object.keys(groups).sort().map(label => ({ label, options: groups[label].sort((x, y) => x.rank - y.rank || x.name.localeCompare(y.name)) })),
                        optionIds, optionCount: optionIds.length,
                    });
                }
            }
            return res;
        },
        // Every ability the character has (passive, actions and reactions)
        allAbilities: function () {
            return [...this.myatb.passive, ...this.myatb.actions, ...this.myatb.reactions];
        },
        // Where boosts come from: each ability's always-on boosts + the toggles that are active.
        // [{ o: object holding the boost keys, owner: ability (for rank formulas) }]
        // Abilities whose passive boosts apply right now: always-on ones, plus conditional
        // passives ("condition": toggle label) while that combat state is ticked
        activeAbilities: function () {
            return this.allAbilities.filter(ab => !ab.condition || this.isToggleActive(ab.condition));
        },
        boostSources: function () {
            const res = this.activeAbilities.map(ab => ({ o: ab, owner: ab }));
            for (const ab of this.toggleableAbilities)
                if (this.isToggleActive(ab.toggle.label)) res.push({ o: ab.toggle, owner: ab });
            return res;
        },
        // "Usar el modificador de este rango (si es mayor)": target → best { value, source }
        // Targets: Físico / Voluntad / Mental (saves), Esquiva, Parada
        modReplacements: function () {
            const res = {};
            for (const { o, owner } of this.boostSources) {
                if (!o.replace_mod || !owner.skill || !(owner.skill in this.ranks)) continue;
                const rd = this.ranks[owner.skill];
                const statVal = this.finalStats[this.getMainStat(rd.stat)].value;
                if (statVal === '-') continue;
                const value = statVal + this.getRank(owner.skill);
                for (const target of o.replace_mod)
                    if (!res[target] || value > res[target].value) res[target] = { value, source: rd.name };
            }
            return res;
        },
        toggleableAbilities: function () {
            const all = [...this.myatb.passive, ...this.myatb.actions, ...this.myatb.reactions];
            const seen = new Set();
            return all.filter(a => {
                if (!a.toggle) return false;
                const key = a.toggle.label;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        },
        toggleBuffs: function () {
            const buffs = {
                adv: [], adv_tags: [], saves: [], hits: 0,
                stat_min: null, stat_min_list: [], ce: 0,
                resistances: [], immunities: [], damage: []
            };
            for (const ab of this.toggleableAbilities) {
                if (!this.isToggleActive(ab.toggle.label)) continue;
                const t = ab.toggle;
                if (t.adv) t.adv.forEach(a => { if (!buffs.adv.includes(a)) buffs.adv.push(a); });
                if (t.adv_tags) t.adv_tags.forEach(a => { if (!buffs.adv_tags.includes(a)) buffs.adv_tags.push(a); });
                if (t.saves) t.saves.forEach(s => { if (!buffs.saves.includes(s)) buffs.saves.push(s); });
                if (t.hits) { const h = this.evalRankValue(t.hits, ab); if (!isNaN(h)) buffs.hits += h; }
                if (t.stat_min != null && (buffs.stat_min === null || t.stat_min > buffs.stat_min)) buffs.stat_min = t.stat_min;
                if (t.stat_min_list) t.stat_min_list.forEach(s => { if (!buffs.stat_min_list.includes(s)) buffs.stat_min_list.push(s); });
                if (t.ce) {
                    if (typeof t.ce === 'number') buffs.ce += t.ce;
                    else if (t.ce.toLowerCase() === 'rango') buffs.ce += (ab.rank || 0);
                }
                if (t.resistances) t.resistances.forEach(r => { if (!buffs.resistances.includes(r)) buffs.resistances.push(r); });
                if (t.immunities) t.immunities.forEach(r => { if (!buffs.immunities.includes(r)) buffs.immunities.push(r); });
                if (t.damage) { const b = this.damageBoostOf(ab); buffs.damage.push(b.dice + (b.type ? ' ' + b.type : '')); }
            }
            return buffs;
        },
        shieldCounters: function () {
            return this.sumAllKeys('ce', this.myatb.passive) + this.toggleBuffs.ce;
        },
    },
    created() {
        this.getData("talents", '/data/builder/talents.json');
        this.loadRanksFromWebsite();
        this.getData("eqList", '/data/builder/equipment.json');
        this.getData("eqAtb", '/data/builder/equipment-abilities.json');
        this.getData("eqUpg", '/data/builder/equipment-upgrades.json');
        this.getData("races", '/data/builder/races.json');
        this.getData("divinepatrons", '/data/builder/divine-patrons.json');
        this.getData("arcanespecs", '/data/builder/arcane-specs.json');
        if (this.tableroMode) {   // the token's sheet comes from the board (this browser's own character untouched)
            this.noPersist = true;
            this.defaultTalents();
            this.initTableroMode();
            return;
        }
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem("currentCharacter")); } catch (e) { }
        if (saved)
            this.loadCharacter(saved);
        else
            this.defaultTalents();
        this.initTaller();
    },
    watch: {
        characterSnapshot: function () { this.persistCharacter(); },
    }
});
