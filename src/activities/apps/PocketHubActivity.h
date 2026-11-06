#pragma once

#include <I18n.h>

#include <vector>

#include "activities/Activity.h"
#include "apps/sdk/AppManifest.h"

// PERSONAL: the Pocket Hub (home tile "Apps"): built-in mini apps plus every
// Pocket SDK app found on the card, as pages of icons three to a row. An SDK
// app hides the built-in it replaces. Only the shown page's manifests are kept
// in memory, so the number of installed apps costs 64 bytes each. Each app is an Activity pushed on top of
// the hub, so Back (finish()) returns here and sleep runs every app's onExit().
class PocketHubActivity final : public Activity {
 public:
  bool wantsTouchButtons() const override { return true; }  // PERSONAL-HOOK(touch-buttons)
  PocketHubActivity(GfxRenderer& renderer, MappedInputManager& mappedInput)
      : Activity("PocketHub", renderer, mappedInput) {}
  void onEnter() override;
  void loop() override;
  void render(RenderLock&&) override;

 private:
  static constexpr int MAX_BUILT_INS = 8;
  static constexpr int MAX_SDK_APPS = 64;
  static constexpr int COLUMNS = 3;
  struct SdkEntry {
    char folder[40];   // under /apps
    char sortKey[24];  // start of the English name
  };
  std::vector<SdkEntry> sdkApps;        // every valid app on the card, sorted by name
  std::vector<AppManifest> pageApps;    // full manifests of the SDK apps on the shown page
  uint8_t builtIn[MAX_BUILT_INS] = {};  // indexes into the built-in table that are shown
  int builtIns = 0;
  int selected = 0;
  int rowsPerPage = 1;
  int page = 0;  // the page pageApps holds
  int fastRefreshes = 0;

  int count() const;
  int pageSize() const { return rowsPerPage * COLUMNS; }
  std::vector<AppManifest> loadPage(int p) const;
  const AppManifest* sdkApp(int index) const;
  const char* name(int index) const;
  void open(int index);
  void move(int delta);
  void drawCell(int index, int x, int y, int w, int h) const;
};
