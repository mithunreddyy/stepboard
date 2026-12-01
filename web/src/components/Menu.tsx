/** A "More" button with a shadcn dropdown: keyboard movement, Escape and focus return come from it. */
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

/** One entry. `pressed` makes it a toggle that shows its state. */
export interface MenuItem {
  label: string;
  onSelect(): void;
  pressed?: boolean;
  danger?: boolean;
}

/** Props for the menu. */
interface Props {
  label: string;
  items: MenuItem[];
  buttonText?: string;
}

/** The menu button and its popup list. */
export function Menu({ label, items, buttonText = "More" }: Props) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" aria-label={label}>
          {buttonText}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {items.map((item) =>
          item.pressed === undefined ? (
            <DropdownMenuItem key={item.label} variant={item.danger ? "destructive" : "default"} className="max-md:min-h-11 pointer-coarse:min-h-11" onSelect={item.onSelect}>
              {item.label}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuCheckboxItem key={item.label} checked={item.pressed} className="max-md:min-h-11 pointer-coarse:min-h-11" onCheckedChange={item.onSelect}>
              {item.label}
            </DropdownMenuCheckboxItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
