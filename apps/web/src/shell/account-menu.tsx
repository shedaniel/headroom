import { Avatar, GearIcon } from "../icons.tsx";
import { useDevicePrefs } from "../lib/device-prefs.ts";
import { Menu, MenuBlock, MenuItem, MenuSeparator, MenuWho } from "../ui/menu.tsx";
import { Segmented } from "../ui/segmented.tsx";

/**
 * The avatar menu: appearance selector and Settings.
 */
export function AccountMenu(props: { readonly name: string; readonly onSettings: () => void }) {
  const prefs = useDevicePrefs();
  return (
    <Menu
      label="Account Menu"
      trigger={<Avatar seed={props.name} />}
      triggerClassName="avatar"
      openOnHover
    >
      <MenuWho lead="Headroom" name={props.name} face={<Avatar seed={props.name} />} />
      <MenuBlock>
        <Segmented
          full
          label="Appearance"
          value={prefs.appearance}
          onChange={(appearance) => prefs.setAppearance(appearance)}
          options={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </MenuBlock>
      <MenuSeparator />
      <MenuItem icon={<GearIcon />} onSelect={props.onSettings}>
        Settings
      </MenuItem>
    </Menu>
  );
}
