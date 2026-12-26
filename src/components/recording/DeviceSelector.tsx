import { useTranslation } from "react-i18next";
import type { AudioDevice } from "@/lib/types";

interface DeviceSelectorProps {
  devices: AudioDevice[];
  selectedDeviceId: string | null;
  onSelect: (deviceId: string) => void;
  disabled?: boolean;
}

export function DeviceSelector({
  devices,
  selectedDeviceId,
  onSelect,
  disabled,
}: DeviceSelectorProps) {
  const { t } = useTranslation();
  const inputDevices = devices.filter((d) => d.isInput);

  return (
    <div>
      <label className="text-sm font-medium mb-2 block">{t("recording.input_device")}</label>
      <select
        value={selectedDeviceId ?? ""}
        onChange={(e) => onSelect(e.target.value)}
        disabled={disabled || inputDevices.length === 0}
        className="w-full px-3 py-2 rounded-md border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {inputDevices.length === 0 ? (
          <option value="">{t("recording.no_input_devices")}</option>
        ) : (
          <>
            <option value="">{t("recording.default_device")}</option>
            {inputDevices.map((device) => (
              <option key={device.id} value={device.id}>
                {device.isDefault
                  ? t("recording.device_default", { device: device.name })
                  : device.name}
              </option>
            ))}
          </>
        )}
      </select>
    </div>
  );
}
