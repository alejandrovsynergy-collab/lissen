# Lissen

Firebase web app reconstructed from the deployed `lissen-mvp` project.

## Structure

- `public/` - Firebase Hosting static app
- `functions/` - Cloud Functions source recovered from deployed function source packages
- `firestore.rules` - Firestore security rules
- `storage.rules` - Storage security rules
- `firestore.indexes.json` - Firestore indexes
- `recovery/` - manifests and archived recovery material

## Local Preview

```bash
firebase emulators:start --only hosting
```

## Deploy

```bash
firebase deploy --only hosting
firebase deploy --only firestore:rules,firestore:indexes,storage
firebase deploy --only functions
```

## Notes

The frontend source maps were not published, so `public/` contains the production HTML/CSS/JS bundle rather than the original frontend source files.
