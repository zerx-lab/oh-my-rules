pub use nsh_base::theme;
use nsh_base::{SheetEvent, alert_dialog, button, checkbox, sheet, tab, tabs};
use nsh_core::prelude::*;

#[derive(Clone, Copy)]
pub enum Tone {
    Normal,
    Muted,
    Primary,
    Success,
    Warning,
    Danger,
}

impl Tone {
    pub fn ink(self) -> AdaptiveColor {
        let t = theme();
        match self {
            Self::Normal => t.foreground,
            Self::Muted => t.muted_foreground,
            Self::Primary => t.primary,
            Self::Success => t.color("success").unwrap_or(t.primary),
            Self::Warning => t.color("warning").unwrap_or(t.foreground),
            Self::Danger => t.destructive,
        }
    }
}

fn feedback_ms() -> f32 {
    if reduce_motion() { 0.0 } else { 100.0 }
}

pub fn heading(label: impl IntoReactive<SharedString>) -> Text {
    text(label)
        .role(AccessibilityRole::Header)
        .font_weight(FontWeight::BOLD)
        .number_of_lines(1)
}

pub fn caption(label: impl IntoReactive<SharedString>) -> Text {
    text(label).text_color(|| theme().muted_foreground)
}

pub fn action(
    label: &'static str,
    tone: Tone,
    disabled: Signal<bool>,
    run: impl Fn() + 'static,
) -> impl IntoElement {
    let primary = matches!(tone, Tone::Primary);
    button()
        .accessibility_label(label)
        .disabled(disabled)
        .on_press(run)
        .px_3()
        .py_1()
        .bg(move || {
            if primary {
                theme().primary
            } else {
                theme().muted
            }
        })
        .hover(|s| s.opacity(0.85))
        .active(|s| s.opacity(0.65))
        .focus_visible(|s| s.outline(px(2.0)).outline_color(|| theme().ring))
        .disabled_style(|s| s.opacity(0.45))
        .transition_colors()
        .duration(feedback_ms)
        .child(
            text(label)
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(move || {
                    if primary {
                        theme().primary_foreground
                    } else {
                        tone.ink()
                    }
                }),
        )
}

pub fn search(query: Signal<String>, field: ElementRef) -> impl IntoElement {
    nsh_core::element::input()
        .element_ref(&field)
        .label("搜索技能")
        .placeholder("搜索名称或描述")
        .placeholder_color(|| color(theme().muted_foreground))
        .value(query)
        .on_change(move |s: &str| query.set(s.to_owned()))
        .flex_1()
        .min_w(px(0.0))
        .px_2()
        .py_1()
        .bg(|| theme().muted)
        .focus(|s| s.bg(|| theme().accent))
}

pub fn choices<T: Copy + PartialEq + 'static>(
    group: &'static str,
    options: impl IntoIterator<Item = (T, &'static str)>,
    selected: impl Fn() -> T + Copy + 'static,
    disabled: impl Fn() -> bool + Copy + 'static,
    select: impl Fn(T) + Copy + 'static,
    caption: impl Fn(T, &'static str) -> SharedString + Copy + 'static,
) -> impl IntoElement {
    tabs()
        .accessibility_label(group)
        .flex_row()
        .gap_1()
        .indicator_style(|s| s.top_0().bottom_0().bg(|| theme().accent))
        .children(options.into_iter().map(move |(value, label)| {
            let active = move || selected() == value;
            tab()
                .accessibility_label(label)
                .selected(active)
                .disabled(disabled)
                .disabled_style(|s| s.opacity(0.45))
                .on_press(move |_: &()| select(value))
                .px_2()
                .py_1()
                .hover(|s| s.bg(|| theme().muted))
                .active(|s| s.bg(|| theme().accent))
                .focus_visible(|s| s.outline(px(2.0)).outline_color(|| theme().ring))
                .child(
                    text(move || caption(value, label))
                        .style_when(active, |s| s.font_weight(FontWeight::BOLD))
                        .text_color(move || {
                            if active() {
                                theme().primary
                            } else {
                                theme().muted_foreground
                            }
                        }),
                )
        }))
}

/// A checkbox whose children name what it selects.
pub fn check(
    label: &'static str,
    checked: impl Fn() -> bool + Copy + 'static,
    disabled: Signal<bool>,
    toggle: impl Fn(bool) + 'static,
    content: impl IntoElement,
) -> impl IntoElement {
    checkbox()
        .accessibility_label(label)
        .checked(checked)
        .disabled(disabled)
        .on_change(move |next: &bool| toggle(*next))
        .flex_row()
        .items_center()
        .gap_2()
        .px_2()
        .py_1()
        .hover(|s| s.bg(|| theme().muted))
        .focus_visible(|s| s.outline(px(2.0)).outline_color(|| theme().ring))
        .disabled_style(|s| s.opacity(0.45))
        .transition_colors()
        .duration(feedback_ms)
        .indicator_style(|s| {
            s.size(px(16.0))
                .border_1()
                .items_center()
                .justify_center()
        })
        .indicator_class("border-input checked:bg-primary checked:border-primary")
        .indicator(
            text("\u{2713}")
                .font_weight(FontWeight::BOLD)
                .text_color(|| theme().primary_foreground)
                .style_when(move || !checked(), |s| s.opacity(0.0)),
        )
        .child(content)
}

/// A panel at the right edge over the page, named `label` for screen
/// readers; Escape and a press beside it close it.
pub fn panel(
    label: &'static str,
    open: Signal<bool>,
    closed: impl Fn() + 'static,
    content: impl IntoElement + 'static,
) -> impl IntoElement {
    sheet()
        .accessibility_label(label)
        .side(nsh_core::overlay::Placement::Right)
        .open(move || Some(open.get()))
        .on_open_change(move |e: &SheetEvent| {
            if let SheetEvent::OpenChange(next, _) = e {
                open.set(*next);
                if !*next {
                    closed();
                }
            }
        })
        .popup_style(|s| {
            s.w(px(44.0 * 8.0))
                .border_l_1()
                .border_color(|| theme().border)
                .bg(|| theme().background)
        })
        .child(content)
}

pub fn row(
    name: impl Fn() -> SharedString + Copy + 'static,
    state: impl Fn() -> (SharedString, Tone) + Copy + 'static,
    selected: impl Fn() -> bool + Copy + 'static,
    select: impl Fn() + Copy + 'static,
) -> impl IntoElement {
    let focus = element_ref();
    focus.on_focus_in(select);
    view().element_ref(&focus).child(
        button()
            .accessibility_label(move || Some(format!("{}，{}", name(), state().0).into()))
            .selected(selected)
            .on_press(select)
            .flex_row()
            .items_center()
            .gap_2()
            .px_2()
            .py_2()
            .hover(|s| s.bg(|| theme().muted))
            .active(|s| s.opacity(0.65))
            .selected_style(|s| s.bg(|| theme().accent))
            .focus_visible(|s| s.outline(px(2.0)).outline_color(|| theme().ring))
            .transition_colors()
            .duration(feedback_ms)
            .child(text(move || if selected() { "▸" } else { " " }).text_color(|| theme().primary))
            .child(
                text(name)
                    .flex_1()
                    .number_of_lines(1)
                    .style_when(selected, |s| s.font_weight(FontWeight::BOLD)),
            )
            .child(text(move || state().0).text_color(move || state().1.ink())),
    )
}

pub async fn confirm_remove(name: &str, paths: &[String]) -> Result<bool, String> {
    let result = alert_dialog()
        .title(format!("卸载 {name}？"))
        .description(format!(
            "将删除以下副本，保留技能源文件：\n{}",
            paths.join("\n")
        ))
        .cancel("cancel", "取消")
        .destructive("remove", "卸载")
        .show()
        .await
        .map_err(|e| e.to_string())?;
    Ok(result.action.as_deref() == Some("remove"))
}
