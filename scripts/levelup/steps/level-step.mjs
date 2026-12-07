import { tpl, t } from "../../config.mjs";
import { atLevel } from "../levelup-state.mjs";
import { hpStep } from "./hp-step.mjs";
import { subclassStep } from "./subclass-step.mjs";
import { asiStep } from "./asi-step.mjs";
import { choicesStep } from "./choices-step.mjs";
import { traitStep } from "./trait-step.mjs";
import { grantStep } from "./grant-step.mjs";
import { optionalGrantStep } from "./optional-grant-step.mjs";
import { nativeFlowStep } from "./native-flow-step.mjs";
import { specializationStep } from "./specialization-step.mjs";

/**
 * The decision components that can appear on a single level's screen, in display order: hit points
 * first, then the subclass pick (which can reveal features below it), then ASI/feat, then feature
 * and trait choices. Each is the same module that used to be its own rail step; here it contributes
 * a *block* to one combined screen instead of owning a screen of its own.
 *
 * For a junior dev: don't confuse these with the creation "step modules". A creation step (see
 * origin-step.mjs) owns a whole screen and implements isComplete/context/handle. These level-up
 * "components" instead implement isCompleteAt(state, level) and sectionsAt(ctx, level) — the extra
 * `level` arg is because ONE screen shows all decisions for one character level, and each component
 * contributes a block to it. levelStep() below is the real step; it just composes these components.
 */
// The specialization leads: it is advice that colours the picks below it (first level screen only).
const COMPONENTS = [specializationStep, hpStep, subclassStep, asiStep, choicesStep, traitStep, grantStep, optionalGrantStep,
  nativeFlowStep];

/**
 * Route a step action to the component that owns it, by the action's prefix. The action names are
 * already component-unique (`hp*`, `asi*`, `choice*`, `trait*`, `pick-subclass`), so the existing
 * per-component templates need no extra tagging to work inside the combined screen.
 * @param {string} action
 * @returns {object|null}
 */
function routeFor(action) {
  if ( action.startsWith("hp") ) return hpStep;
  if ( action.startsWith("asi") ) return asiStep;
  if ( action.startsWith("choice") ) return choicesStep;
  if ( action.startsWith("trait") ) return traitStep;
  if ( action.startsWith("optionalGrant") ) return optionalGrantStep;
  if ( action.startsWith("grant") ) return grantStep;
  if ( action === "pick-subclass" ) return subclassStep;
  if ( action === "specPick" ) return specializationStep;
  return null;
}

/**
 * Build the step for one gained character level: a single screen carrying *every* decision that
 * level introduces (hit points, subclass, ASI/feat, features, traits). This replaces the old
 * one-decision-per-screen rail. Per §2.2 of the level-up plan a level-up is a pipeline — choosing a
 * subclass (or a feat) can reveal further choices — so the screen is rebuilt each render and any
 * revealed block simply appears in place. Multi-level jumps produce one of these per level, in
 * order; the registry assembles them from {@link LevelUpState#gainedLevels}.
 * @param {number} level        The class level this screen covers.
 * @param {string} [className]  Names the class on the label ("Wizard 3") — passed for a
 *   multiclass character, where a bare "Level 3" would read as the *character* level.
 * @returns {object}
 */
export function levelStep(level, className = "") {
  return {
    id: `level-${level}`,
    icon: "fa-solid fa-trophy-star",
    label: className
      ? t("levelup.step.level.classLabel", { class: className, level })
      : t("levelup.step.level.label", { level }),
    template: "levelup/level",
    level,

    isComplete(state) {
      return COMPONENTS.every(c => c.isCompleteAt(state, level));
    },

    /**
     * Whether this level asks nothing but hit points, which start answered (the average, or the
     * maximum in a "Maximum only" world). Navigation passes over such a level when the GM turns on
     * "Skip levels with nothing to choose" (see the level-up shell). The first level's specialization advice is checked by the shell,
     * since finding it is asynchronous.
     */
    isQuiet(state) {
      const decisions = [state.subclassSteps, state.asiSteps, state.choiceSteps, state.traitSteps,
        state.grantSteps, state.optionalGrantSteps, state.nativeSteps];
      return decisions.every(records => !atLevel(records, level).length) && hpStep.isCompleteAt(state, level);
    },

    summary(state) {
      // Echo the chosen subclass in the rail (the one pick worth surfacing there); otherwise blank.
      const record = atLevel(state.subclassSteps, level)[0];
      const sub = record && state.driver.subclassState(record);
      return sub?.chosen ? sub.name : "";
    },

    async context(ctx) {
      const blocks = [];
      for ( const component of COMPONENTS ) {
        const data = await component.sectionsAt(ctx, level);
        if ( !data ) continue;
        // A component may hand back one block or a list of them. Splitting matters where a level
        // grants several decisions of the same kind — a new character's species, background and
        // class proficiencies all at once: pooled under one heading, one decision greying out an
        // option in another (already-known skills, say) reads as a glitch rather than a rule.
        const parts = Array.isArray(data) ? data : [data];
        const componentComplete = component.isCompleteAt(ctx.state, level);
        for ( const part of parts ) {
          // A stable per-screen key — one block of each type per level, or one per decision when
          // the component splits — so the collapsed/expanded state persists as the shell rebuilds
          // the step set each render.
          const key = `${level}:${component.id}${part.key ? `:${part.key}` : ""}`;
          // A split block reports its own decision's completion; a pooled one the component's.
          const complete = part.complete ?? componentComplete;
          blocks.push({
            type: component.id,
            icon: component.icon,
            template: tpl(`${component.template}.hbs`),
            // A single-section feature/trait block names itself after that section (e.g. "Fighting
            // Style") rather than the generic "Features"; everything else uses its component label.
            label: part.blockLabel ?? t(component.labelKey),
            // The header pill: a count/value while choosing, a tick once the block is satisfied.
            status: part.blockStatus ?? null,
            showStatus: complete || (part.blockStatus != null),
            // Drives the card/icon size tier for option grids (see styles/creator/09-choices-equipment.css [data-density]).
            density: part.density ?? "standard",
            ...part,
            // After the spread: the block's own identity and state win over the component's raw data.
            complete,
            key,
            // Collapsible header (like the creation choice checklist): expanded unless collapsed.
            open: !ctx.state.collapsedBlocks.has(key)
          });
        }
      }
      return { level, blocks };
    },

    handle(action, el, ctx) {
      // Purely-UI collapse toggle for a block's header; the dispatcher re-renders after.
      if ( action === "toggle-block" ) {
        const collapsed = ctx.state.collapsedBlocks;
        const key = el.dataset.block;
        if ( collapsed.has(key) ) collapsed.delete(key);
        else collapsed.add(key);
        return;
      }
      return routeFor(action)?.handle(action, el, ctx);
    }
  };
}
