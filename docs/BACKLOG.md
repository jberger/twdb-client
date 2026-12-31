# twdb-client backlog

Running queue of open work. Shipped items drop to the register at the bottom, one line each.

- **`updatePhoto`: send the form's current values, including `photo_name`.** Each photo's edit
  form (`typewriter_editor_photos.php?gallery_id=N`) now has a hidden `photo_name` field, a
  32-character hex value. It was not there when the fixtures were recorded on 2026-06-26, and it
  is not the MD5 of the image's file name. Joel thinks it was added for us: the client submits a
  value and TWDB returns it, even after it renames the image on its side. Find out what TWDB
  expects there, and whether the server now needs it. Also, `updatePhoto` sends an empty
  `photo_desc` when the caller passes no description, and the form now shows the stored caption
  (for example "the original sales receipt"). So an edit without a description wipes the caption.
  The fix for both: read the photo's form first and start from its values.

- **TWDB code change, December 2026: confirm the writes.** TWDB announced new server code. On
  2026-12-31 a read-only check of every page the client uses showed the same form actions, fields
  and parsed results as the fixtures, except `photo_name` above. No POST was sent, so the first
  real push should confirm that create, edit, links and photos still save.

## Shipped (kept for reference)
