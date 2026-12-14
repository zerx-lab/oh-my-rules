//! Local skill catalog for Native Shell.

mod catalog;
mod manager;
mod source;
mod ui;

use nsh_core::element::desktop::window as app_window;
use nsh_core::prelude::*;

#[native_module("oh-my-rules/native")]
fn native(registry: &mut Registry) {
    registry.register::<App>();
}

/// The skill manager's main surface.
#[component]
pub fn App() -> impl IntoElement {
    app_window().id("main").content(manager::screen)
}
