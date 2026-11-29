import { useLingui } from "@lingui/react/macro";
import { queryOptions, useQuery } from "@tanstack/react-query";
import type { SensitivitySuggestionDto } from "../../../src/api-types.ts";
import type { DetectConfig } from "../../../src/types.ts";
import { api } from "../../api.ts";
import { formatArea } from "../../detect/model.ts";
import { modeOf } from "../../detect/object-model.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";

/** 建議依已儲存的設定算；儲存了新的靈敏度之後要重算，所以值放進 key */
export const sensitivitySuggestionQuery = (id: string, saved: Pick<DetectConfig, "threshold" | "minArea">) =>
  queryOptions({ queryKey: ["cameras", id, "sensitivity-suggestion", { threshold: saved.threshold, minArea: saved.minArea }], queryFn: () => api.sensitivitySuggestion(id) });

/**
 * 靈敏度建議：動作偵測的設定頁在靈敏度下方顯示。依這台最近 14 天每段動作有沒有辨識到物件，
 * 建議比較不靈敏的設定。套用只改表單，要使用者自己儲存。
 */
export function SensitivitySuggestion({ cameraId, saved, value, objectsOn, active, word, onApply }: { cameraId: string; saved: DetectConfig; value: DetectConfig; objectsOn: boolean; active: boolean; word: (threshold: number) => string; onApply: (change: { threshold: number; minArea: number }) => void }) {
  const { t } = useLingui();
  const recognizing = objectsOn && modeOf(value.objectMode) !== "off";
  const query = useQuery({ ...sensitivitySuggestionQuery(cameraId, saved), enabled: active && recognizing });

  if (!recognizing) {
    return (
      <div className="set-block">
        <div className="callout">
          <Icon name="info" />
          <span>{t`Turn on object recognition for this camera and CookieNVR can suggest a sensitivity, based on which motions turn out to contain something.`}</span>
        </div>
      </div>
    );
  }
  const s: SensitivitySuggestionDto | undefined = query.data;
  if (!s) return null;

  if (s.state === "collecting") {
    const { need, objects, empty } = s;
    return (
      <div className="set-block">
        <div className="callout">
          <Icon name="info" />
          <span>{t`Collecting data to suggest a sensitivity. It needs at least ${need} motions where an object was recognized and ${need} where nothing was. So far: ${objects} and ${empty}.`}</span>
        </div>
      </div>
    );
  }
  if (s.state === "none") {
    return (
      <div className="set-block">
        <div className="callout sug">
          <Icon name="info" />
          <div className="sug-body">
            <p>{t`No change to suggest. In the last 14 days, no less sensitive setting could skip enough of the motion where nothing was recognized while keeping all the motion with objects.`}</p>
            {modeOf(value.objectMode) === "annotate" ? <p>{t`If those events still bother you, for example a bug right in front of the lens, set object detection below to "Filter": events are then created only when something you watch for is recognized. Anything recognition misses gets no event, though 24-hour recording keeps it.`}</p> : null}
          </div>
        </div>
      </div>
    );
  }

  const { skipped, empty, objects, threshold, minArea, eventIds } = s;
  const applied = value.threshold === threshold && value.minArea === minArea;
  const level = word(threshold);
  const area = formatArea(minArea);
  const changes = [...(threshold !== saved.threshold ? [t`Sensitivity: ${level}`] : []), ...(minArea !== saved.minArea ? [t`Change area larger than ${area} of the picture`] : [])];
  return (
    <div className="set-block">
      <div className="callout sug">
        <Icon name="info" />
        <div className="sug-body">
          <p>
            <b>{t`Suggested change`}</b>
          </p>
          <ul>
            {changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <p>{t`In the last 14 days this would have skipped ${skipped} of the ${empty} motions where nothing was recognized. All ${objects} motions where an object was recognized would still be detected.`}</p>
          {eventIds.length ? (
            <>
              <p className="sug-cap">{t`Motions it would have skipped. Check that nobody is in them.`}</p>
              <div className="sug-shots">
                {eventIds.map((id) => (
                  <img key={id} src={api.eventThumbUrl(id)} alt="" loading="lazy" />
                ))}
              </div>
            </>
          ) : null}
          <p className="hint">{t`This is only a suggestion. It relies on object recognition, which can miss things, so a real motion could be skipped too.`}</p>
          {applied ? (
            <p className="sug-applied">
              <Icon name="check" size={15} />
              <span>{t`Applied. Save to keep it.`}</span>
            </p>
          ) : (
            <Button small onClick={() => onApply({ threshold, minArea })}>
              {t`Apply`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
