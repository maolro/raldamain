Vue.component('v-equipage', {
    template: `
<div>
    <div class="row justify-content-center my-2">
        <h2>Equipamiento</h2>
    </div>
    <template v-for="sl in upgradeSlots">
    <div class="row my-2 justify-content-center align-items-center" :key="sl.slot">
        <div class="col-6 d-flex align-items-center">
            <b>{{ sl.label }}</b>
            <small v-if="r.itemEp(sl.slot)" class="ml-2 eq-ep" title="Puntos de Equipo: el objeto y sus mejoras">{{ r.itemEp(sl.slot) }} PE</small>
            <button v-if="hasItem(sl.slot)" type="button" class="btn btn-sm btn-outline-secondary ml-auto eq-up-add"
                :title="'Añadir una mejora a ' + equipment[sl.slot].name" @click="addUpgrade(sl.slot)">＋</button>
        </div>
        <div class="col-6">
            <v-select-search v-bind:optionsobj="sl.opts"
                :placeholder="getPlaceholder(equipment[sl.slot])"
                v-on:selected-key="addItem(sl.slot, sl.cat, $event)">
            </v-select-search>
        </div>
    </div>
<div :key="sl.slot + '-req'" v-if="unmet(sl.cat, equipment[sl.slot])" class="text-warning small text-right eq-req">⚠ Requiere {{ unmet(sl.cat, equipment[sl.slot]) }}: sus habilidades, mejoras y hechizos no se aplican</div>
    <div v-for="(uid, i) in upgradesOf(sl.slot)" :key="sl.slot + '-up-' + i"
        class="row mb-1 justify-content-center align-items-center eq-up-row">
        <div class="col-6 text-right"><small class="text-muted">↳ Mejora</small></div>
        <div class="col-6 d-flex align-items-center">
            <select class="form-control form-control-sm" :value="uid" @change="setUpgrade(sl.slot, i, $event.target.value)">
                <option value="">— Elige una mejora —</option>
                <option v-for="o in upgradeOptions(sl.slot, i)" :key="o.id" :value="o.id" :disabled="!!o.why"
                    :title="o.why || o.description">{{ o.name }} (+{{ o.ep || 0 }} PE){{ o.why ? ' · ' + o.why : '' }}</option>
            </select>
            <button type="button" class="btn btn-sm btn-link text-danger px-1" title="Quitar esta mejora"
                @click="removeUpgrade(sl.slot, i)">✕</button>
        </div>
    </div>
    </template>
    <div class="row my-2 justify-content-center">
        <div class="col-6">
            <b>Cabeza</b>
        </div>
        <div class="col-6">
            <v-select-search v-bind:optionsobj="optsHead" 
                :placeholder="getPlaceholder(equipment.head)"
                v-on:selected-key="addItem('head', 'head', $event)">
            </v-select-search>
        </div>
    </div>
    <div v-if="unmet('head', equipment.head)" class="text-warning small text-right eq-req">⚠ Requiere {{ unmet('head', equipment.head) }}: sus habilidades, mejoras y hechizos no se aplican</div>
    <div class="row my-2 justify-content-center">
        <div class="col-6">
            <b>Bolsa</b>
        </div>
        <div class="col-6">
            <v-minusplusfield v-bind:value="bagItems" :min="0" :max="10"
            v-on:input="bagItems = $event"></v-minusplusfield>
        </div>
    </div>
    <div v-for="(value, index) in bagslots" class="mb-2">
        <v-select-search v-bind:optionsobj="optsBag" :placeholder="getPlaceholder(equipment.bag[index])"
            v-on:selected-key="addBagItem($event, index)">
        </v-select-search>
        <div v-if="unmet('bag', bagslots[index])" class="text-warning small text-right eq-req">⚠ Requiere {{ unmet('bag', bagslots[index]) }}: sus habilidades, mejoras y hechizos no se aplican</div>
    </div>
    <div v-if="totalEp" class="row my-2 justify-content-center">
        <div class="col-12 text-right"><b>Total:</b> {{ totalEp }} PE
            <small class="text-muted">(objetos y mejoras)</small></div>
    </div>
</div>
`,
    props: {
        equipment: {
            default: {},
            type: Object,
            required: true
        },
        eqlist: {
            default: {},
            type: Object,
            required: true
        },
        bagslots: {
            type: Array
        },
    },
    data: function() {
        return {
            bagItems: (this.bagslots || []).length,
        };
    },
    computed: {
        // Picker options per slot, each with "— Sin equipar —" first
        optsArmor: function () { return this.withNone(this.eqlist.armor); },
        optsWeapons: function () { return this.withNone(this.eqlist.weapons); },
        optsHead: function () { return this.withNone(this.eqlist.head); },
        optsBag: function () { return this.withNone(this.eqlist.bag); },
        r: function () { return this.$root; },
        // Armor and weapons: they take mejoras (＋ adds a row under them)
        upgradeSlots: function () {
            return [
                { slot: 'armor', label: 'Armadura', cat: 'armor', opts: this.optsArmor },
                { slot: 'mainHand', label: 'Mano Principal', cat: 'weapons', opts: this.optsWeapons },
                { slot: 'secondHand', label: 'Mano Secundaria', cat: 'weapons', opts: this.optsWeapons },
            ];
        },
        // PE of everything worn and carried, upgrades included
        totalEp: function () {
            const r = this.r;
            const bag = (this.bagslots || []).reduce((n, it) => n + r.itemBaseEp('bag', it), 0);
            return ['armor', 'mainHand', 'secondHand', 'head'].reduce((n, s) => n + r.itemEp(s), 0) + bag;
        },
    },
    methods: {
        // Options with a first "— Sin equipar —" entry (empty items like head "" are hidden)
        withNone(obj) {
            const res = { '__none': { name: '— Sin equipar —' } };
            for (const k in (obj || {})) {
                if (obj[k] && obj[k].name && obj[k].name.trim()) res[k] = obj[k];
            }
            return res;
        },
        addItem(slot, cat, id) {
            // a copy (its mejoras are this character's, not the list's); another weapon or armor keeps them
            const prev = ((this.equipment[slot] || {}).upgrades || []).slice();
            if (cat in this.eqlist && id in this.eqlist[cat])
                this.equipment[slot] = prev.length ? { ...this.eqlist[cat][id], upgrades: prev } : { ...this.eqlist[cat][id] };
            else
                this.equipment[slot] = {};
        },
        // The stat requirements of an item the character doesn't meet ("INT 3+"), or ''
        unmet(cat, it) {
            const def = this.r.itemDef(cat, it);
            return def ? this.r.unmetRequirements(def).join(', ') : '';
        },
        hasItem(slot) { const it = this.equipment[slot]; return !!(it && it.name && it.name.trim()); },
        upgradesOf(slot) { return this.hasItem(slot) ? (this.equipment[slot].upgrades || []) : []; },
        setUpgrades(slot, list) { this.$set(this.equipment[slot], 'upgrades', list); },
        addUpgrade(slot) { this.setUpgrades(slot, this.upgradesOf(slot).concat('')); },
        removeUpgrade(slot, i) { const l = this.upgradesOf(slot).slice(); l.splice(i, 1); this.setUpgrades(slot, l); },
        setUpgrade(slot, i, id) { const l = this.upgradesOf(slot).slice(); l[i] = id; this.setUpgrades(slot, l); },
        // The mejoras row i may pick: those of the item's kind; "why" says why one can't be
        // (already there, another of its group, magical on a firearm)
        upgradeOptions(slot, i) {
            const r = this.r, cat = r.upgradeCat(slot);
            const list = (r.eqUpg && r.eqUpg[cat]) || {};
            const others = this.upgradesOf(slot).filter((x, j) => j !== i && x);
            const firearm = cat === 'weapons' && r.itemIsFirearm(this.equipment[slot]);
            return Object.keys(list).map(id => {
                const u = list[id];
                let why = '';
                if (others.includes(id)) why = 'ya la tiene';
                else if (u.group && others.some(o => list[o] && list[o].group === u.group)) why = 'ya tiene otra de este tipo';
                else if (firearm && u.magical) why = 'no en armas de fuego';
                else if (r.unmetRequirements(u).length) why = 'requiere ' + r.unmetRequirements(u).join(', ');
                return { id, ...u, why };
            });
        },
        eqOptions(slot) {
            let res = [];
            if (slot in this.eqlist) {
                res = Object.keys(this.eqlist[slot]).map(key => ({
                    key: key,
                    name: this.eqlist[slot][key].name
                }));
            }
            return res;
        },
        addBagItem(id, index){
            if(id !== '__none' && id in this.eqlist['bag'])
                this.$set(this.bagslots, index, {...this.eqlist['bag'][id]});
            else
                this.$set(this.bagslots, index, {});
        },
        getPlaceholder(equipmentPart) {
            if (equipmentPart && equipmentPart.name) {
                return equipmentPart.name;
            }
            return "";
        }
    },
    watch: {
        equipment: {
            handler: function (newVal) {
                this.equipment = newVal;
            }
        },
        eqlist: {
            handler: function (newVal) {
                this.eqlist = newVal;
            }
        },
        bagslots: {
            handler: function (newVal) {
                this.bagslots = newVal;
            }
        },
        bagItems(newCount) {
            if (newCount < this.bagslots.length) {
              this.bagslots.splice(newCount);
            } 
            else {
                while (this.bagslots.length < newCount) {
                    this.bagslots.push({});
                }
            }
        }
    },
});