/**
 * 履歴を出すときに、使わなかったワザと、番を終えた時点で残っていた行動を履歴に書く包み。手を選ぶ基準そのものは変えない。
 *
 * 開発責任者が読む履歴(計測が書く `-game-histories.md`)には、使わなかったワザだけを書く。番を終えた時点で残っていた行動は、
 * 開発責任者が読むときに、実際に選んだ手と見分けにくく、選ぶべき手は盤面から開発責任者が判断できるため書かない。残っていた
 * 行動も書くのは、負けの原因を数えて調べる履歴(`print:playing-policy-game-histories`)だけ。
 */

import { listUsableAttacksOfActive } from "./card-effects.ts";
import type { PlayingPolicy } from "./engine.ts";
import { describeAction, listAvailableActions } from "./player-actions.ts";

/** policy の選び方はそのままに、使わなかったワザを履歴に書く判断基準を返す。 */
export function createPolicyRecordingUnusedAttacks(
  policy: PlayingPolicy
): PlayingPolicy {
  return {
    ...policy,
    chooseAttack: (context) => {
      const chosen = policy.chooseAttack(context);
      if (chosen === undefined) {
        const unused = listUsableAttacksOfActive(context);
        if (unused.length > 0) {
          context.state.record(
            `使わなかったワザ: ${unused.map(({ attack }) => attack.name).join("、")}`
          );
        }
      }
      return chosen;
    },
  };
}

/** policy の選び方はそのままに、番を終えた時点で残っていた行動と、使わなかったワザを履歴に書く判断基準を返す。 */
export function createPolicyRecordingUnusedActions(
  policy: PlayingPolicy
): PlayingPolicy {
  return {
    ...createPolicyRecordingUnusedAttacks(policy),
    playTurn: (context) => {
      policy.playTurn(context);
      const { state } = context;
      const remaining = listAvailableActions(context).filter(
        (action) => action.kind !== "endTurn"
      );
      if (remaining.length > 0) {
        state.record(
          `番を終えた時点で残っていた行動: ${remaining
            .map((action) => describeAction(state, action))
            .join("、")}`
        );
      }
    },
  };
}
