"use client";

import { useState } from "react";
import type { UnreadableChats } from "@/src/core";

/** Sidebar line for session files the app could not read: without it they are
 *  simply missing from the list. Stays until the files are fixed or removed. */
export function UnreadableChatsNotice({ unreadable }: { unreadable: UnreadableChats | null }) {
	const [open, setOpen] = useState(false);
	if (!unreadable || unreadable.files.length === 0) return null;
	const { folder, files } = unreadable;
	return (
		<div role="alert" data-testid="sidebar-unreadable-chats" className="mx-3 mt-2 text-xs text-error">
			<div className="flex items-start gap-2">
				<span className="min-w-0 flex-1">{`${files.length} ${files.length === 1 ? "chat" : "chats"} couldn't be read`}</span>
				<button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="shrink-0 text-muted-foreground hover:text-foreground">
					{open ? "Hide" : "Details"}
				</button>
			</div>
			{open && (
				<div className="mt-1 max-h-32 overflow-y-auto">
					<ul>
						{files.map(({ file, reason }) => <li key={file} className="break-all">{`${file}: ${reason}`}</li>)}
					</ul>
					<p className="mt-1 break-all text-muted-foreground">{`The files are kept in ${folder}.`}</p>
				</div>
			)}
		</div>
	);
}
