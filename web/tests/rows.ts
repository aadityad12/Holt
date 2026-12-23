import { fireEvent } from "@testing-library/react";

/** Opens every closed row, as the owner does before reading or acting on one. */
export function openRows(container: ParentNode = document): void {
  for (const toggle of container.querySelectorAll('.item-row-toggle[aria-expanded="false"]')) {
    fireEvent.click(toggle);
  }
}
