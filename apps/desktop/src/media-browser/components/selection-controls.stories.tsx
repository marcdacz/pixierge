import type { Meta, StoryObj } from "@storybook/react-vite";
import { SelectionActions, SessionActionDialog } from "./selection-controls";
import { createLibrary } from "../fixtures";
const meta = {
  title: "Components/Selection actions",
  component: SelectionActions,
  args: {
    count: 4,
    busy: false,
    onAction: () => {},
    onInvert: () => {},
    onClear: () => {},
  },
  decorators: [
    (Story) => (
      <div className="pixierge" style={{ padding: 24 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SelectionActions>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Selected: Story = {};
export const NoSelection: Story = { args: { count: 0 } };
export const Pending: Story = { args: { busy: true } };
export const DestinationPending: Story = {
  render: () => (
    <SessionActionDialog
      action="move"
      count={4}
      folders={createLibrary().folders}
      busy
      error=""
      onClose={() => {}}
      onConfirm={() => {}}
    />
  ),
};
export const Retry: Story = {
  render: () => (
    <SessionActionDialog
      action="copy"
      count={4}
      folders={createLibrary().folders}
      busy={false}
      error="The action could not finish. Your selection is preserved. Try again."
      onClose={() => {}}
      onConfirm={() => {}}
    />
  ),
};
