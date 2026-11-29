import { useLingui } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { useReducer, useRef, useState, type FormEvent } from "react";
import type { CameraDto } from "../../../src/api-types.ts";
import { api } from "../../api.ts";
import { putItem } from "../../data/cache.ts";
import { camerasQuery, settingsQuery, systemQuery } from "../../data/queries.ts";
import { useRetainedItem } from "../../data/use-retained-item.ts";
import { errMsg } from "../../format.ts";
import { Button } from "../../ui/Button.tsx";
import { confirmDialog } from "../../ui/Dialog.tsx";
import { FormStatus } from "../../ui/FormStatus.tsx";
import { ErrorBox, PageError, QueryGate } from "../../ui/states.tsx";
import { toast } from "../../ui/toast.tsx";
import { SettingsSubpage } from "../settings/SettingsLayout.tsx";
import { DetectSection } from "./DetectSection.tsx";
import { draftOf, editReducer, planSave, sectionChanged } from "./form-model.ts";
import { homekitQuery } from "./HomekitSection.tsx";

/** 打開頁面時從目前的設定複製一份，之後 SSE 推來的狀態更新不會蓋掉正在編輯的值 */
function DetectForm({ camera }: { camera: CameraDto }) {
  const { t } = useLingui();
  const qc = useQueryClient();
  const objects = useQuery(settingsQuery).data?.objects.enabled ?? false;
  const homekit = useQuery(homekitQuery(camera.id)).data;
  const open = (from = draftOf(camera.config)) => ({ type: "open", key: "detect", from }) as const;
  const [state, dispatch] = useReducer(editReducer, null, () => editReducer(null, open()));
  const edit = state!;
  /** 放棄變更後加一：滑桿與遮罩編輯器自己記著值，要換 key 才會重新從設定開始 */
  const [round, setRound] = useState(0);
  const busy = edit.status !== "editing";
  const dirty = sectionChanged("detect", edit.draft, edit.start);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useBlocker({
    shouldBlockFn: async () => {
      if (!dirtyRef.current) return false;
      return !(await confirmDialog(t`Leave this page?`, t`Unsaved changes will be lost.`, { confirmLabel: t`Leave`, danger: true }));
    },
    enableBeforeUnload: () => dirtyRef.current,
  });

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !dirty) return;
    const plan = planSave(edit, camera.config, homekit ? { enabled: homekit.enabled } : camera.config.homekit);
    if ("error" in plan) return dispatch({ type: "fail", error: plan.error });
    dispatch({ type: "submit", status: "saving" });
    try {
      const cam = await api.updateCamera(camera.id, plan.config);
      putItem(qc, camerasQuery, cam);
      void qc.invalidateQueries({ queryKey: systemQuery.queryKey });
      dispatch(open(draftOf(cam.config)));
      toast(t`Saved`);
    } catch (err) {
      dispatch({ type: "fail", error: { summary: errMsg(err) } });
    }
  };

  const d = edit.draft;
  return (
    <form className="detect-page" noValidate onSubmit={(e) => void save(e)}>
      <div inert={busy}>
        <DetectSection key={round} camera={camera} value={d.detect!} saved={edit.start.detect!} onChange={(patch) => dispatch({ type: "patch", patch: { detect: { ...d.detect!, ...patch } } })} onvif={d.type === "tapo" || d.onvifOn} objects={objects} />
      </div>
      {dirty || busy || edit.error ? (
        <div className="form-bar">
          <FormStatus error={edit.error} />
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => {
              dispatch(open());
              setRound((n) => n + 1);
            }}
          >
            {t`Discard changes`}
          </button>
          <Button variant="primary" type="submit" busy={busy} disabled={!dirty}>
            <span>{busy ? t`Saving…` : t`Save`}</span>
          </Button>
        </div>
      ) : null}
    </form>
  );
}

/** 攝影機的偵測設定，自己一頁 */
export function DetectPage({ id }: { id: string }) {
  const { t } = useLingui();
  const cams = useQuery(camerasQuery);
  const cam = useRetainedItem(cams.data, (c) => c.id === id);
  const name = cam?.config.name ?? "";
  return (
    <SettingsSubpage title={cam ? t`Detection for "${name}"` : t`Detection`} back={`/settings/cameras/${id}`}>
      <QueryGate queries={[cams]}>
        {() => (cam ? <DetectForm key={id} camera={cam} /> : <ErrorBox error={new PageError(t`Camera not found`, t`It may have been deleted.`, { label: t`Back to cameras`, to: "/settings/cameras" })} />)}
      </QueryGate>
    </SettingsSubpage>
  );
}
